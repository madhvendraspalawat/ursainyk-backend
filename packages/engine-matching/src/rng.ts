// A small seeded generator (xoshiro128**). Every random choice in matching
// goes through one of these, so a slate can be replayed from its seed.
// Nothing here reads Math.random or the clock.

export interface Rng {
  /** Uniform in [0, 1). */
  next(): number;
}

function rotl(x: number, k: number): number {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

/** A 32-bit finaliser: every input bit affects every output bit. */
function fmix32(z: number): number {
  z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
  z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
  return (z ^ (z >>> 16)) >>> 0;
}

/**
 * @param seedHex 32 hex characters (16 bytes), as stored on a slate.
 *
 * The seed is not used as the generator's state directly. All of it is
 * hashed first and the four state words are drawn from that hash, so every
 * state word depends on every seed bit: seeds that differ in one bit, repeat
 * a word, or are mostly zeros still give unrelated streams.
 */
export function rngFromSeed(seedHex: string): Rng {
  if (!/^[0-9a-fA-F]{32}$/.test(seedHex))
    throw new Error('seed must be 32 hex characters');
  let h = 0;
  for (const i of [0, 8, 16, 24]) {
    const word = parseInt(seedHex.slice(i, i + 8), 16);
    h = fmix32((Math.imul(h, 31) + word + 0x9e3779b9) >>> 0);
  }
  const s: number[] = [];
  for (let j = 0; j < 4; j++) {
    h = fmix32((h + 0x9e3779b9) >>> 0);
    s.push(h);
  }
  // An all-zero state never leaves zero.
  if (!s.some((v) => v !== 0)) s[0] = 0x9e3779b9;
  return {
    next(): number {
      const result = Math.imul(rotl(Math.imul(s[1], 5) >>> 0, 7), 9) >>> 0;
      const t = (s[1] << 9) >>> 0;
      s[2] = (s[2] ^ s[0]) >>> 0;
      s[3] = (s[3] ^ s[1]) >>> 0;
      s[1] = (s[1] ^ s[2]) >>> 0;
      s[0] = (s[0] ^ s[3]) >>> 0;
      s[2] = (s[2] ^ t) >>> 0;
      s[3] = rotl(s[3], 11);
      return result / 4294967296;
    },
  };
}

/** A uniformly shuffled copy (Fisher–Yates). */
export function shuffled<T>(items: readonly T[], rng: Rng): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** `count` of the items, uniformly, without replacement. */
export function sample<T>(items: readonly T[], count: number, rng: Rng): T[] {
  return shuffled(items, rng).slice(0, Math.max(0, count));
}
