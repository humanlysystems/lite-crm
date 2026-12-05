/**
 * Post-quantum passkeys: lets @simplewebauthn/server verify ML-DSA (FIPS 204) passkey signatures on Workers.
 *
 * The library already understands ML-DSA credentials (COSE kty AKP, alg -48/-49/-50) and runs every WebAuthn
 * check itself (challenge, origin, RP ID, flags, counter). The one missing piece is the signature primitive:
 * it asks WebCrypto for "ML-DSA-44/65/87", which the Workers runtime does not implement yet. This module hands
 * the library a WebCrypto whose importKey/verify fall back to @noble/post-quantum (audited, pure TypeScript)
 * for those three names only. Every other algorithm, and ML-DSA too once the runtime supports it natively,
 * goes to the runtime's own WebCrypto unchanged.
 *
 * The library also asks `SubtleCrypto.supports("verify", "ML-DSA-44")` before accepting an ML-DSA credential;
 * the wrapped SubtleCrypto answers yes for the three ML-DSA names. The library reads both once and caches them,
 * so install() must run before the first passkey ceremony; src/routes/passkeys.ts calls it at module load.
 */
import { ml_dsa44, ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";

/** WebCrypto algorithm argument: a name or an object with one (the Workers types don't export AlgorithmIdentifier). */
type AlgorithmName = string | { name: string };

const ML_DSA_VARIANTS = { "ML-DSA-44": ml_dsa44, "ML-DSA-65": ml_dsa65, "ML-DSA-87": ml_dsa87 } as const;
type MlDsaName = keyof typeof ML_DSA_VARIANTS;

/** COSE algorithm ids offered at registration: ML-DSA first, classical ones for authenticators without it. */
export const PASSKEY_ALGORITHM_IDS = [
  -49, // ML-DSA-65
  -48, // ML-DSA-44
  -50, // ML-DSA-87
  -8, // EdDSA (Ed25519)
  -7, // ES256
  -257, // RS256
];

/** Stand-in for a CryptoKey that only this module's verify() accepts. */
class MlDsaPublicKey {
  readonly type = "public";
  readonly extractable = false;
  readonly usages = ["verify"];
  constructor(
    readonly algorithm: { name: MlDsaName },
    readonly publicKeyBytes: Uint8Array,
  ) {}
}

function mlDsaName(algorithm: AlgorithmName | undefined): MlDsaName | null {
  const name = typeof algorithm === "string" ? algorithm : algorithm?.name;
  return name && name in ML_DSA_VARIANTS ? (name as MlDsaName) : null;
}

function base64urlToBytes(value: string): Uint8Array {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  return Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
}

function toBytes(data: BufferSource): Uint8Array {
  return data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

/** Only the JWK shape the library builds for AKP keys: { kty: "AKP", alg, pub }. */
function importMlDsaJwk(name: MlDsaName, keyData: JsonWebKey & { pub?: string }): MlDsaPublicKey {
  if (keyData.kty !== "AKP" || keyData.alg !== name || typeof keyData.pub !== "string") {
    throw new DOMException("Unsupported ML-DSA key data", "DataError");
  }
  const publicKeyBytes = base64urlToBytes(keyData.pub);
  if (publicKeyBytes.length !== ML_DSA_VARIANTS[name].lengths.publicKey) {
    throw new DOMException("Wrong ML-DSA public key length", "DataError");
  }
  return new MlDsaPublicKey({ name }, publicKeyBytes);
}

function wrapSubtle(native: SubtleCrypto): SubtleCrypto {
  const importKey = async (...args: Parameters<SubtleCrypto["importKey"]>) => {
    const [format, keyData, algorithm] = args;
    try {
      return await native.importKey(...args);
    } catch (err) {
      const name = mlDsaName(algorithm);
      // Fall back only for ML-DSA and only when the runtime says it doesn't know the algorithm.
      if (!name || format !== "jwk" || (err as Error).name !== "NotSupportedError") throw err;
      return importMlDsaJwk(name, keyData as JsonWebKey) as unknown as CryptoKey;
    }
  };
  const verify = async (algorithm: AlgorithmName, key: CryptoKey, signature: BufferSource, data: BufferSource) => {
    if (!(key instanceof MlDsaPublicKey)) return native.verify(algorithm, key, signature, data);
    if (mlDsaName(algorithm) !== key.algorithm.name) throw new DOMException("Algorithm does not match key", "InvalidAccessError");
    // WebAuthn ML-DSA is pure ML-DSA with an empty context (draft-ietf-cose-dilithium).
    return ML_DSA_VARIANTS[key.algorithm.name].verify(toBytes(signature), toBytes(data), key.publicKeyBytes);
  };
  return new Proxy(native, {
    get(target, prop) {
      if (prop === "importKey") return importKey;
      if (prop === "verify") return verify;
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

let installed = false;

/** Replaces globalThis.crypto with a wrapper whose subtle can verify ML-DSA. Idempotent. */
export function installMlDsaWebCrypto(): void {
  if (installed) return;
  // The Workers types declare crypto and SubtleCrypto as globals, not as properties of globalThis.
  const runtimeGlobals = globalThis as unknown as { crypto: Crypto; SubtleCrypto: typeof SubtleCrypto };
  const native = runtimeGlobals.crypto;
  const subtle = wrapSubtle(native.subtle);
  const wrapped = new Proxy(native, {
    get(target, prop) {
      if (prop === "subtle") return subtle;
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  Object.defineProperty(globalThis, "crypto", { value: wrapped, configurable: true, writable: true });

  // SubtleCrypto.supports() is a newer static; absent on a runtime, the library treats ML-DSA as unsupported.
  const NativeSubtleCrypto = runtimeGlobals.SubtleCrypto as typeof SubtleCrypto & { supports?: (op: string, alg: AlgorithmName) => boolean };
  const supports = (operation: string, algorithm: AlgorithmName): boolean => {
    if (operation === "verify" && mlDsaName(algorithm)) return true;
    try {
      return NativeSubtleCrypto.supports?.(operation, algorithm) ?? false;
    } catch {
      return false;
    }
  };
  const wrappedConstructor = new Proxy(NativeSubtleCrypto, {
    get(target, prop) {
      return prop === "supports" ? supports : Reflect.get(target, prop, target);
    },
  });
  Object.defineProperty(globalThis, "SubtleCrypto", { value: wrappedConstructor, configurable: true, writable: true });
  installed = true;
}
