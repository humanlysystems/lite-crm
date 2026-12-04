// ULID: 48-bit millisecond time + 80 random bits, Crockford base32. Sortable by creation time,
// so lists ordered by id are ordered by age without an extra index.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function newId(at: Date = new Date()): string {
  let time = at.getTime();
  let timePart = "";
  for (let i = 0; i < 10; i++) {
    timePart = ALPHABET[time % 32] + timePart;
    time = Math.floor(time / 32);
  }
  // 16 random bytes, each reduced mod 32: 256 is a multiple of 32, so there is no modulo bias.
  const random = crypto.getRandomValues(new Uint8Array(16));
  let randomPart = "";
  for (let i = 0; i < 16; i++) {
    randomPart += ALPHABET[random[i]! % 32];
  }
  return timePart + randomPart;
}
