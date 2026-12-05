// A minimal software WebAuthn authenticator for tests: ES256 or ML-DSA-65 key, "none" attestation.
// It builds the same JSON a browser's navigator.credentials.create()/get() returns, so the server's
// real verification code runs end to end. Test-only; never imported by src/.
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { base64url } from "../../src/lib/crypto";

const encoder = new TextEncoder();

// ---- tiny CBOR encoder (only the types WebAuthn needs) ----
function cborHead(major: number, value: number): number[] {
  if (value < 24) return [(major << 5) | value];
  if (value < 256) return [(major << 5) | 24, value];
  if (value < 65536) return [(major << 5) | 25, value >> 8, value & 255];
  return [(major << 5) | 26, (value >>> 24) & 255, (value >> 16) & 255, (value >> 8) & 255, value & 255];
}

type Cbor = number | string | Uint8Array | Map<Cbor, Cbor>;

function cbor(value: Cbor): number[] {
  if (typeof value === "number") return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  if (typeof value === "string") {
    const bytes = encoder.encode(value);
    return [...cborHead(3, bytes.length), ...bytes];
  }
  if (value instanceof Uint8Array) return [...cborHead(2, value.length), ...value];
  const out = cborHead(5, value.size);
  for (const [k, v] of value) out.push(...cbor(k), ...cbor(v));
  return out;
}

// ---- helpers ----
const concat = (...parts: (Uint8Array | number[])[]) => new Uint8Array(parts.flatMap((p) => [...p]));
const u32 = (n: number) => [(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];
const sha256 = async (data: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", data));
const b64 = (bytes: Uint8Array) => base64url(bytes);

function fromBase64url(value: string): Uint8Array {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  return Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
}

// WebCrypto signs ECDSA as raw r||s; WebAuthn carries ASN.1 DER.
function rawSignatureToDer(raw: Uint8Array): Uint8Array {
  const integer = (bytes: Uint8Array) => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0) i++;
    let trimmed = [...bytes.slice(i)];
    if (trimmed[0]! & 0x80) trimmed = [0, ...trimmed];
    return [0x02, trimmed.length, ...trimmed];
  };
  const body = [...integer(raw.slice(0, 32)), ...integer(raw.slice(32))];
  return new Uint8Array([0x30, body.length, ...body]);
}

export interface SoftAuthenticator {
  credentialId: string;
  /** Answer registration options with an attestation response, as navigator.credentials.create() would. */
  register(options: { challenge: string }): Promise<unknown>;
  /** Answer authentication options with an assertion response, as navigator.credentials.get() would. */
  authenticate(options: { challenge: string }, overrides?: { origin?: string }): Promise<unknown>;
}

export type SoftAlgorithm = "ES256" | "ML-DSA-65";

interface SoftKey {
  cosePublicKey: Uint8Array;
  sign(data: Uint8Array): Promise<Uint8Array>;
}

async function es256Key(): Promise<SoftKey> {
  const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey;
  return {
    // COSE_Key: kty EC2 (2), alg ES256 (-7), crv P-256 (1), x, y.
    cosePublicKey: new Uint8Array(
      cbor(new Map<Cbor, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, fromBase64url(jwk.x!)], [-3, fromBase64url(jwk.y!)]])),
    ),
    sign: async (data) =>
      rawSignatureToDer(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, data))),
  };
}

function mlDsa65Key(): SoftKey {
  const { publicKey, secretKey } = ml_dsa65.keygen(crypto.getRandomValues(new Uint8Array(32)));
  return {
    // COSE_Key: kty AKP (7), alg ML-DSA-65 (-49), pub (-1).
    cosePublicKey: new Uint8Array(cbor(new Map<Cbor, Cbor>([[1, 7], [3, -49], [-1, publicKey]]))),
    sign: async (data) => ml_dsa65.sign(data, secretKey),
  };
}

export async function createSoftAuthenticator(rpId: string, origin: string, algorithm: SoftAlgorithm = "ES256"): Promise<SoftAuthenticator> {
  const key = algorithm === "ML-DSA-65" ? mlDsa65Key() : await es256Key();
  const cosePublicKey = key.cosePublicKey;
  const idBytes = crypto.getRandomValues(new Uint8Array(16));
  const credentialId = b64(idBytes);
  const rpIdHash = await sha256(encoder.encode(rpId));
  let signCount = 0;

  const clientData = (type: string, challenge: string, o: string) =>
    encoder.encode(JSON.stringify({ type, challenge, origin: o, crossOrigin: false }));

  return {
    credentialId,

    async register(options) {
      signCount += 1;
      const flags = 0x45; // user present + user verified + attested credential data
      const attestedData = concat(new Uint8Array(16), [idBytes.length >> 8, idBytes.length & 255], idBytes, cosePublicKey);
      const authData = concat(rpIdHash, [flags], u32(signCount), attestedData);
      const attestationObject = new Uint8Array(
        cbor(new Map<Cbor, Cbor>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]])),
      );
      return {
        id: credentialId,
        rawId: credentialId,
        type: "public-key",
        response: {
          clientDataJSON: b64(clientData("webauthn.create", options.challenge, origin)),
          attestationObject: b64(attestationObject),
          transports: ["internal"],
        },
        clientExtensionResults: {},
      };
    },

    async authenticate(options, overrides = {}) {
      signCount += 1;
      const authData = concat(rpIdHash, [0x05], u32(signCount)); // user present + user verified
      const clientDataJSON = clientData("webauthn.get", options.challenge, overrides.origin ?? origin);
      const signed = concat(authData, await sha256(clientDataJSON));
      return {
        id: credentialId,
        rawId: credentialId,
        type: "public-key",
        response: {
          clientDataJSON: b64(clientDataJSON),
          authenticatorData: b64(authData),
          signature: b64(await key.sign(signed)),
        },
        clientExtensionResults: {},
      };
    },
  };
}
