/**
 * Node's `crypto` for the browser: hashes and HMAC from the noble hashes package (synchronous, as Node's are), random values from Web Crypto, and public and private key objects for the DER and PEM forms the CLI uses (SPKI, X.509 certificates, SEC1, PKCS8 and PKCS1). The operations that cannot be done without a native implementation (signing, ciphers, key generation, X509Certificate) throw, as they did in the reference, so a caller sees a clear error and never a wrong result.
 */
import { hmac } from "@noble/hashes/hmac.js";
import { md5, sha1 } from "@noble/hashes/legacy.js";
import { sha256, sha384, sha512 } from "@noble/hashes/sha2.js";
import type { CHash } from "@noble/hashes/utils.js";
import { Buffer } from "buffer";

/** Data accepted by `update`: text (in the given encoding) or bytes. */
export type HashInput = string | Uint8Array | ArrayBuffer;

/** What `digest` returns for an encoding: text for a named encoding, otherwise a Buffer. */
export type DigestEncoding = BufferEncoding | "buffer";

/** The incremental hash object `createHash` returns. */
export interface HashObject {
  update: (data: HashInput, encoding?: BufferEncoding) => HashObject;
  digest: (encoding?: DigestEncoding) => Buffer | string;
  copy: () => HashObject;
}

/** The incremental HMAC object `createHmac` returns. */
export interface HmacObject {
  update: (data: HashInput, encoding?: BufferEncoding) => HmacObject;
  digest: (encoding?: DigestEncoding) => Buffer | string;
}

const algorithms = new Map<string, CHash>([
  ["md5", md5],
  ["sha1", sha1],
  ["sha256", sha256],
  ["sha384", sha384],
  ["sha512", sha512],
  ["sha-1", sha1],
  ["sha-256", sha256],
  ["sha-384", sha384],
  ["sha-512", sha512],
]);

/** The hash function an algorithm name selects, or an error naming the unsupported digest. */
function pick(algorithm: string): CHash {
  const hash = algorithms.get(algorithm.toLowerCase());
  if (!hash) throw new Error(`Digest method not supported: ${algorithm}`);

  return hash;
}

function toBytes(data: HashInput, encoding?: BufferEncoding): Uint8Array {
  if (typeof data === "string") return Buffer.from(data, encoding);

  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

function format(bytes: Uint8Array, encoding: DigestEncoding | undefined): Buffer | string {
  return encoding !== undefined && encoding !== "buffer"
    ? Buffer.from(bytes).toString(encoding)
    : Buffer.from(bytes);
}

/** A hash object over md5, sha1, sha256, sha384 or sha512 (also spelled "sha-1" and so on, in any case). Data is buffered and hashed at `digest`, so `digest` may be called again after more `update` calls. */
export function createHash(algorithm: string): HashObject {
  const chunks: Uint8Array[] = [];
  const hash: HashObject = {
    update: (data, encoding) => {
      chunks.push(toBytes(data, encoding));

      return hash;
    },
    digest: (encoding) => format(pick(algorithm)(Buffer.concat(chunks)), encoding),
    copy: () => {
      const copy = createHash(algorithm);
      for (const chunk of chunks) copy.update(chunk);

      return copy;
    },
  };

  return hash;
}

/** An HMAC object over the same algorithms as `createHash`; the key is bytes, or text as UTF-8. */
export function createHmac(algorithm: string, key: HashInput): HmacObject {
  const chunks: Uint8Array[] = [];
  const secret = toBytes(key);
  const mac: HmacObject = {
    update: (data, encoding) => {
      chunks.push(toBytes(data, encoding));

      return mac;
    },
    digest: (encoding) => format(hmac(pick(algorithm), secret, Buffer.concat(chunks)), encoding),
  };

  return mac;
}

/** Random bytes from Web Crypto: a Buffer, or with a callback, delivered to it in a microtask and returning undefined. */
export function randomBytes(size: number): Buffer;
export function randomBytes(
  size: number,
  done: (error: Error | null, bytes: Buffer) => void,
): undefined;
export function randomBytes(
  size: number,
  done?: (error: Error | null, bytes: Buffer) => void,
): Buffer | undefined {
  const bytes = Buffer.from(crypto.getRandomValues(new Uint8Array(size)));
  if (!done) return bytes;
  queueMicrotask(() => {
    done(null, bytes);
  });

  return undefined;
}

/** A random version 4 UUID. */
export const randomUUID = (): string => crypto.randomUUID();

/** A random integer in `[min, max)`, or in `[0, min)` when only one bound is given. Not uniform to the last bit and not cryptographic: it uses Math.random, as the reference did. */
export function randomInt(min: number, max?: number): number {
  const [low, high] = max === undefined ? [0, min] : [min, max];

  return low + Math.floor(Math.random() * (high - low));
}

/** Fills a typed array with random values. */
export const getRandomValues = <T extends ArrayBufferView<ArrayBuffer>>(array: T): T =>
  crypto.getRandomValues(array);

/** Whether two byte arrays of equal length hold the same bytes, comparing every byte whatever the first difference. Different lengths are unequal (Node throws instead). */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (const [index, byte] of a.entries()) difference |= byte ^ (b[index] ?? 0);

  return difference === 0;
}

/** The algorithm names `createHash` accepts. */
export const getHashes = (): string[] => [...algorithms.keys()];

export const webcrypto = globalThis.crypto;
export const subtle = globalThis.crypto.subtle;

/** A function standing in for an operation the shim cannot do: it takes any arguments and always throws. */
type Unavailable = (...args: readonly never[]) => never;

const unavailable =
  (name: string): Unavailable =>
  () => {
    throw new Error(`crypto.${name} is not available in the browser shim`);
  };

// ---- Public and private key objects for the DER and PEM forms the CLI uses: SPKI, X.509 certificates, SEC1 and PKCS8 EC keys. ----

const TAG_SEQUENCE = 0x30;
const TAG_BIT_STRING = 0x03;
const TAG_CONTEXT_0 = 0xa0;
const TAG_CONTEXT_1 = 0xa1;
const LONG_FORM = 0x80;
const LENGTH_MASK = 0x7f;
const BASE_128 = 128;
const CONTINUATION = 0x80;
const OID_FIRST_ARC = 40;
const SHORT_LENGTH_LIMIT = 128;
const ONE_BYTE_LIMIT = 256;
const LONG_ONE_BYTE = 0x81;
const LONG_TWO_BYTES = 0x82;
const BYTE_MASK = 255;
const BYTE_BITS = 8;
const PEM_LINE = 64;
// Field positions in a certificate's TBSCertificate after the optional [0] version: serial, signature, issuer, validity, subject, then the public key.
const CERT_SPKI_OFFSET = 5;

/** One DER element: its tag and the offsets of the element, its header's end (`start`) and its end. */
interface DerElement {
  tag: number;
  hdr: number;
  len: number;
  start: number;
  end: number;
  off: number;
}

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("malformed ASN.1 structure");

  return value;
}

/** Parses the DER element that starts at `offset`. */
function der(buffer: Uint8Array, offset = 0): DerElement {
  const tag = must(buffer[offset]);
  let len = must(buffer[offset + 1]);
  let hdr = 2;
  if (len & LONG_FORM) {
    const count = len & LENGTH_MASK;
    len = 0;
    for (let index = 0; index < count; index++) {
      len = len * ONE_BYTE_LIMIT + must(buffer[offset + 2 + index]);
    }
    hdr = 2 + count;
  }

  return { tag, hdr, len, start: offset + hdr, end: offset + hdr + len, off: offset };
}

/** The elements directly inside a constructed element. */
function children(buffer: Uint8Array, element: Readonly<DerElement>): DerElement[] {
  const found: DerElement[] = [];
  for (let offset = element.start; offset < element.end;) {
    const child = der(buffer, offset);
    found.push(child);
    offset = child.end;
  }

  return found;
}

/** The whole encoding of an element, header included. */
const slice = (buffer: Uint8Array, element: Readonly<DerElement>): Uint8Array =>
  buffer.subarray(element.off, element.end);

function lengthBytes(length: number): number[] {
  if (length < SHORT_LENGTH_LIMIT) return [length];
  if (length < ONE_BYTE_LIMIT) return [LONG_ONE_BYTE, length];

  return [LONG_TWO_BYTES, length >> BYTE_BITS, length & BYTE_MASK];
}

/** A DER element with the given tag around the concatenated parts. */
function wrap(tag: number, ...parts: readonly Uint8Array[]): Buffer {
  const body = Buffer.concat(parts.map((part) => Buffer.from(part)));

  return Buffer.concat([Buffer.from([tag, ...lengthBytes(body.length)]), body]);
}

/** The dotted form of an OID element. */
function oidOf(buffer: Uint8Array, element: Readonly<DerElement>): string {
  const bytes = buffer.subarray(element.start, element.end);
  const first = must(bytes[0]);
  const parts = [Math.floor(first / OID_FIRST_ARC), first % OID_FIRST_ARC];
  let value = 0;
  for (const byte of bytes.subarray(1)) {
    value = value * BASE_128 + (byte & LENGTH_MASK);
    if (!(byte & CONTINUATION)) {
      parts.push(value);
      value = 0;
    }
  }

  return parts.join(".");
}

const KEY_TYPES = new Map<string, string>([
  ["1.2.840.10045.2.1", "ec"],
  ["1.2.840.113549.1.1.1", "rsa"],
  ["1.3.101.112", "ed25519"],
  ["1.3.101.110", "x25519"],
]);
const OID_EC_PUBLIC = Buffer.from("06072a8648ce3d0201", "hex");
const OID_RSA = Buffer.from("06092a864886f70d010101", "hex");
const NULL_PARAMETERS = Buffer.from("0500", "hex");

interface PemParts {
  label: string;
  der: Buffer;
}

function pemParts(text: string): PemParts | null {
  const match = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/.exec(text);
  if (!match) return null;

  return { label: must(match[1]), der: Buffer.from(must(match[2]).replace(/\s+/g, ""), "base64") };
}

function toPem(label: string, bytes: Uint8Array): string {
  const body = Buffer.from(bytes)
    .toString("base64")
    .replace(new RegExp(`(.{${String(PEM_LINE)}})`, "g"), "$1\n")
    .replace(/\n$/, "");

  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}

/** The SubjectPublicKeyInfo of a certificate. */
function spkiFromCert(bytes: Uint8Array): Uint8Array {
  const [tbs] = children(bytes, der(bytes, 0));
  const fields = children(bytes, must(tbs));
  const first = must(fields[0]);

  return slice(bytes, must(fields[(first.tag === TAG_CONTEXT_0 ? 1 : 0) + CERT_SPKI_OFFSET]));
}

/** The SubjectPublicKeyInfo of an ECPrivateKey (version, privateKey, [0] parameters, [1] publicKey), taking the curve from the key or, for PKCS8, from the algorithm identifier. */
function spkiFromSec1(bytes: Uint8Array, algorithmCurve: Uint8Array | null): Uint8Array {
  const fields = children(bytes, der(bytes, 0));
  const parameters = fields.find((element) => element.tag === TAG_CONTEXT_0);
  const publicKey = fields.find((element) => element.tag === TAG_CONTEXT_1);
  const curve = parameters ? slice(bytes, must(children(bytes, parameters)[0])) : algorithmCurve;
  if (!curve || !publicKey) {
    throw new Error(
      "EC private key without embedded public key is not supported in the browser shim",
    );
  }
  const bits = slice(bytes, must(children(bytes, publicKey)[0]));

  return wrap(TAG_SEQUENCE, wrap(TAG_SEQUENCE, OID_EC_PUBLIC, curve), bits);
}

/** The SubjectPublicKeyInfo of a PKCS8 EC key: the curve is in the algorithm identifier, not in the inner key. */
function spkiFromPkcs8(bytes: Uint8Array): Uint8Array {
  const fields = children(bytes, der(bytes, 0));
  const algorithm = children(bytes, must(fields[1]));
  const key = must(fields[2]);
  const curve = algorithm[1];

  return spkiFromSec1(bytes.subarray(key.start, key.end), curve ? slice(bytes, curve) : null);
}

function spkiFromPkcs1(bytes: Uint8Array): Uint8Array {
  return wrap(
    TAG_SEQUENCE,
    wrap(TAG_SEQUENCE, OID_RSA, NULL_PARAMETERS),
    wrap(TAG_BIT_STRING, Buffer.from([0]), bytes),
  );
}

/** A public or private key held as its public SubjectPublicKeyInfo: a private key keeps only the public half, which is all `createPublicKey` and key comparison need. */
export class KeyObject {
  private readonly kind: "public" | "private";

  /** The SubjectPublicKeyInfo DER. Public because key objects are compared through it. */
  readonly spki: Uint8Array;

  constructor(type: "public" | "private", spki: Uint8Array) {
    this.kind = type;
    this.spki = spki;
  }

  get type(): "public" | "private" {
    return this.kind;
  }

  get asymmetricKeyType(): string | undefined {
    const [algorithm] = children(this.spki, der(this.spki, 0));

    return KEY_TYPES.get(oidOf(this.spki, must(children(this.spki, must(algorithm))[0])));
  }

  /** The public key as a PEM string or DER Buffer; other formats throw. */
  export(options: Readonly<{ format?: string; type?: string }> = {}): Buffer | string {
    if (options.format === "pem") return toPem("PUBLIC KEY", this.spki);
    if (options.format === "der") return Buffer.from(this.spki);
    throw new Error("KeyObject.export: only pem and der spki are supported in the browser shim");
  }

  /** Whether two key objects hold the same public key. */
  equals(other: KeyObject): boolean {
    return Buffer.from(this.spki).equals(Buffer.from(other.spki));
  }
}

/** The forms of key input the key functions take. */
export type KeyInput =
  | string
  | Uint8Array
  | { key: string | Uint8Array; format?: string | undefined; type?: string | undefined };

interface KeyBytes {
  label: string | null;
  der: Buffer;
  type?: string | undefined;
}

/** Splits key input into the PEM label and DER bytes, or raw bytes with the declared `type`. */
function keyBytes(input: KeyInput): KeyBytes {
  const keyed = typeof input === "object" && !(input instanceof Uint8Array);
  const raw = keyed ? input.key : input;
  const declaredFormat = keyed ? input.format : undefined;
  const text = typeof raw === "string" ? raw : null;
  const pem =
    text !== null
      ? pemParts(text)
      : declaredFormat === "pem"
        ? pemParts(Buffer.from(raw).toString())
        : null;
  if (pem) return pem;

  return { label: null, der: Buffer.from(raw), type: keyed ? input.type : undefined };
}

const isSpki = (key: KeyBytes): boolean =>
  key.label === "PUBLIC KEY" || (key.label === null && key.type === "spki");
const isPkcs1 = (key: KeyBytes): boolean =>
  key.label === "RSA PUBLIC KEY" || (key.label === null && key.type === "pkcs1");
const isSec1 = (key: KeyBytes): boolean =>
  key.label === "EC PRIVATE KEY" || (key.label === null && key.type === "sec1");
const isPkcs8 = (key: KeyBytes): boolean =>
  key.label === "PRIVATE KEY" || (key.label === null && key.type === "pkcs8");

/** The public key of a PEM or DER SPKI, X.509 certificate, PKCS1 public key, or SEC1 or PKCS8 EC private key, or of another key object. JWK and encrypted keys throw. */
export function createPublicKey(input: KeyInput | KeyObject): KeyObject {
  if (input instanceof KeyObject) return new KeyObject("public", input.spki);
  const key = keyBytes(input);
  if (isSpki(key)) return new KeyObject("public", key.der);
  if (key.label === "CERTIFICATE") return new KeyObject("public", spkiFromCert(key.der));
  if (isPkcs1(key)) return new KeyObject("public", spkiFromPkcs1(key.der));
  if (isSec1(key)) return new KeyObject("public", spkiFromSec1(key.der, null));
  if (isPkcs8(key)) return new KeyObject("public", spkiFromPkcs8(key.der));
  throw new Error(
    "createPublicKey: unsupported key form in the browser shim (JWK and encrypted keys are not implemented)",
  );
}

/** A private key object from a PEM or DER SEC1 or PKCS8 EC key; it holds only the public half. Other forms throw. */
export function createPrivateKey(input: KeyInput): KeyObject {
  const key = keyBytes(input);
  if (isSec1(key)) return new KeyObject("private", spkiFromSec1(key.der, null));
  if (isPkcs8(key)) return new KeyObject("private", spkiFromPkcs8(key.der));
  throw new Error("createPrivateKey: unsupported key form in the browser shim");
}

export const createSign = unavailable("createSign");
export const createVerify = unavailable("createVerify");
export const createCipheriv = unavailable("createCipheriv");
export const createDecipheriv = unavailable("createDecipheriv");
export const pbkdf2Sync = unavailable("pbkdf2Sync");
export const scryptSync = unavailable("scryptSync");
export const generateKeyPairSync = unavailable("generateKeyPairSync");
export const createSecretKey = unavailable("createSecretKey");
export const createECDH = unavailable("createECDH");
export const publicEncrypt = unavailable("publicEncrypt");
export const privateDecrypt = unavailable("privateDecrypt");
export const sign = unavailable("sign");
export const verify = unavailable("verify");

/** Fills a typed array with random values. */
export const randomFillSync = <T extends ArrayBufferView<ArrayBuffer>>(array: T): T =>
  crypto.getRandomValues(array);

/** Not available: constructing one throws. */
export class X509Certificate {
  /** The certificate's subject; never present, because construction throws. */
  declare readonly subject: string;

  constructor() {
    throw new Error("crypto.X509Certificate is not available in the browser shim");
  }
}

export const constants = {};

export default {
  randomFillSync,
  sign,
  verify,
  X509Certificate,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  randomInt,
  getRandomValues,
  timingSafeEqual,
  getHashes,
  webcrypto,
  subtle,
  createPublicKey,
  createPrivateKey,
  createSign,
  createVerify,
  createCipheriv,
  createDecipheriv,
  pbkdf2Sync,
  scryptSync,
  generateKeyPairSync,
  createSecretKey,
  createECDH,
  publicEncrypt,
  privateDecrypt,
  constants,
};
