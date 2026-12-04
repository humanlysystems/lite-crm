// ULID: 48-bit millisecond time + 80 random bits, Crockford base32. Sortable by creation time,
// so lists ordered by id are ordered by age without an extra index.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const RANDOM_CHARS = 16;

// Monotonic within an isolate (the ULID spec's rule): two ids in the same millisecond get the previous random
// part plus one, so "newest first" holds even for rows written back to back. Not request data: only the last
// id's time and random digits, which reveal nothing a reader of the ids couldn't already see.
let lastTime = -1;
let lastRandom: number[] = [];

function freshRandom(): number[] {
  // 16 random bytes, each reduced mod 32: 256 is a multiple of 32, so there is no modulo bias.
  return [...crypto.getRandomValues(new Uint8Array(RANDOM_CHARS))].map((b) => b % 32);
}

/** The random digits plus one, base 32. Overflow (all 31s, 80 bits of luck) wraps to fresh randomness. */
function increment(digits: number[]): number[] {
  const next = [...digits];
  for (let i = next.length - 1; i >= 0; i--) {
    if (next[i]! < 31) {
      next[i]!++;
      return next;
    }
    next[i] = 0;
  }
  return freshRandom();
}

export function newId(at: Date = new Date()): string {
  let time = at.getTime();
  const random = time === lastTime ? increment(lastRandom) : freshRandom();
  lastTime = time;
  lastRandom = random;
  let timePart = "";
  for (let i = 0; i < 10; i++) {
    timePart = ALPHABET[time % 32] + timePart;
    time = Math.floor(time / 32);
  }
  return timePart + random.map((d) => ALPHABET[d]).join("");
}
