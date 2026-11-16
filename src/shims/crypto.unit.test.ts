import nodeCrypto from "node:crypto";
import { describe, expect, it } from "vitest";
import shim, {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  getHashes,
  KeyObject,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
  X509Certificate,
} from "./crypto.ts";

const ALGORITHMS = ["md5", "sha1", "sha256", "sha384", "sha512"] as const;

describe("hashes and HMAC against node:crypto", () => {
  it("matches Node's digests for each algorithm, encoding and update split", () => {
    for (const algorithm of ALGORITHMS) {
      for (const encoding of ["hex", "base64", "base64url", "latin1"] as const) {
        expect(createHash(algorithm).update("abc").digest(encoding)).toBe(
          nodeCrypto.createHash(algorithm).update("abc").digest(encoding),
        );
        expect(createHash(algorithm).update("a").update("bc").digest(encoding)).toBe(
          nodeCrypto.createHash(algorithm).update("abc").digest(encoding),
        );
      }
      expect(createHash(algorithm).update("").digest("hex")).toBe(
        nodeCrypto.createHash(algorithm).update("").digest("hex"),
      );
    }
  });

  it("hashes bytes, array buffers and encoded text like Node", () => {
    const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      nodeCrypto.createHash("sha256").update(bytes).digest("hex"),
    );
    expect(createHash("sha256").update(bytes.buffer).digest("hex")).toBe(
      nodeCrypto.createHash("sha256").update(bytes).digest("hex"),
    );
    expect(createHash("sha1").update("00ff10", "hex").digest("hex")).toBe(
      nodeCrypto.createHash("sha1").update("00ff10", "hex").digest("hex"),
    );
    expect(createHash("md5").update("é").digest("hex")).toBe(
      nodeCrypto.createHash("md5").update("é").digest("hex"),
    );
  });

  it("returns a Buffer when no encoding is given or the encoding is buffer", () => {
    const digest = createHash("sha256").update("x").digest();
    expect(Buffer.isBuffer(digest)).toBe(true);
    expect(digest).toEqual(nodeCrypto.createHash("sha256").update("x").digest());
    expect(createHash("sha256").update("x").digest("buffer")).toEqual(digest);
  });

  it("accepts dashed and upper-case algorithm names and rejects unknown ones", () => {
    expect(createHash("SHA-256").update("a").digest("hex")).toBe(
      nodeCrypto.createHash("sha256").update("a").digest("hex"),
    );
    expect(() => createHash("whirlpool").update("a").digest("hex")).toThrow(
      "Digest method not supported: whirlpool",
    );
  });

  it("copies a hash so that later updates do not affect the original", () => {
    const original = createHash("sha256").update("ab");
    const copy = original.copy().update("c");
    expect(original.digest("hex")).toBe(nodeCrypto.createHash("sha256").update("ab").digest("hex"));
    expect(copy.digest("hex")).toBe(nodeCrypto.createHash("sha256").update("abc").digest("hex"));
  });

  it("matches Node's HMAC for text and byte keys", () => {
    for (const algorithm of ALGORITHMS) {
      expect(createHmac(algorithm, "k").update("msg").digest("hex")).toBe(
        nodeCrypto.createHmac(algorithm, "k").update("msg").digest("hex"),
      );
      const key = new Uint8Array(100).fill(7);
      expect(createHmac(algorithm, key).update("a").update("b").digest("base64")).toBe(
        nodeCrypto.createHmac(algorithm, key).update("ab").digest("base64"),
      );
    }
  });

  it("lists the algorithms it supports", () => {
    expect(getHashes()).toEqual(expect.arrayContaining([...ALGORITHMS, "sha-256"]));
  });
});

describe("random values and comparison", () => {
  it("returns random bytes of the asked length, directly or by callback", async () => {
    expect(randomBytes(8)).toHaveLength(8);
    let returned: unknown = "unset";
    const delivered = await new Promise<Buffer>((resolve) => {
      returned = randomBytes(5, (error, bytes) => {
        expect(error).toBeNull();
        resolve(bytes);
      });
    });
    expect(returned).toBeUndefined();
    expect(delivered).toHaveLength(5);
  });

  it("returns a version 4 UUID and integers within the asked range", () => {
    expect(randomUUID()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(randomInt(5, 6)).toBe(5);
    for (let count = 0; count < 50; count++) {
      const value = randomInt(3);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(3);
    }
  });

  it("compares bytes in constant time like Node for equal-length input", () => {
    expect(timingSafeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
    expect(timingSafeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
    expect(timingSafeEqual(new Uint8Array([1]), new Uint8Array([1, 2]))).toBe(false);
  });
});

/** A DER element: tag, length, body. */
function derElement(tag: number, ...parts: readonly Uint8Array[]): Buffer {
  const body = Buffer.concat(parts);
  const length =
    body.length < 128
      ? [body.length]
      : body.length < 256
        ? [0x81, body.length]
        : [0x82, body.length >> 8, body.length & 255];

  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

/** A minimal self-describing X.509 certificate around a public key: it is structurally valid and unsigned, which is all key extraction reads. */
function certificateAround(spki: Uint8Array): string {
  const name = derElement(
    0x30,
    derElement(
      0x31,
      derElement(0x30, Buffer.from("0603550403", "hex"), derElement(0x0c, Buffer.from("test"))),
    ),
  );
  const signatureAlgorithm = derElement(0x30, Buffer.from("06082a8648ce3d040302", "hex"));
  const validity = derElement(
    0x30,
    derElement(0x17, Buffer.from("260101000000Z")),
    derElement(0x17, Buffer.from("360101000000Z")),
  );
  const tbs = derElement(
    0x30,
    derElement(0xa0, derElement(0x02, Buffer.from([2]))),
    derElement(0x02, Buffer.from([1])),
    signatureAlgorithm,
    name,
    validity,
    name,
    spki,
  );
  const certificate = derElement(
    0x30,
    tbs,
    signatureAlgorithm,
    derElement(0x03, Buffer.from([0, 1, 2, 3])),
  );

  return `-----BEGIN CERTIFICATE-----\n${certificate.toString("base64")}\n-----END CERTIFICATE-----\n`;
}

const hex = (value: Buffer | string): string =>
  typeof value === "string" ? value : value.toString("hex");

describe("key objects against node:crypto, with keys generated for each run", () => {
  const ec = nodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const sec1 = ec.privateKey.export({ format: "pem", type: "sec1" });
  const pkcs8 = ec.privateKey.export({ format: "pem", type: "pkcs8" });
  const spkiPem = ec.publicKey.export({ format: "pem", type: "spki" });
  const spkiDer = ec.publicKey.export({ format: "der", type: "spki" });
  const certificate = certificateAround(spkiDer);

  it("reads an SPKI public key in PEM and in DER", () => {
    for (const input of [spkiPem, { key: spkiDer, format: "der", type: "spki" }] as const) {
      const key = createPublicKey(input);
      const reference = nodeCrypto.createPublicKey(input);
      expect(key.type).toBe(reference.type);
      expect(key.asymmetricKeyType).toBe(reference.asymmetricKeyType);
      expect(hex(key.export({ format: "der", type: "spki" }))).toBe(
        hex(reference.export({ format: "der", type: "spki" })),
      );
    }
    expect(createPublicKey(spkiPem).export({ format: "pem", type: "spki" })).toBe(
      nodeCrypto.createPublicKey(spkiPem).export({ format: "pem", type: "spki" }),
    );
  });

  it("extracts the public key of a certificate", () => {
    expect(hex(createPublicKey(certificate).export({ format: "der", type: "spki" }))).toBe(
      hex(nodeCrypto.createPublicKey(certificate).export({ format: "der", type: "spki" })),
    );
  });

  it("derives the public key of SEC1 and PKCS8 private keys", () => {
    const expected = hex(ec.publicKey.export({ format: "der", type: "spki" }));
    const fromSec1 = createPrivateKey({ key: sec1, format: "pem", type: "sec1" });
    expect(fromSec1.type).toBe("private");
    expect(hex(createPublicKey(fromSec1).export({ format: "der", type: "spki" }))).toBe(expected);
    expect(
      hex(createPublicKey(createPrivateKey(pkcs8)).export({ format: "der", type: "spki" })),
    ).toBe(expected);
    expect(hex(createPublicKey(pkcs8).export({ format: "der", type: "spki" }))).toBe(expected);
    expect(hex(createPublicKey(sec1).export({ format: "der", type: "spki" }))).toBe(expected);
  });

  it("reads SEC1 and PKCS8 keys given as DER bytes with a declared type", () => {
    const expected = hex(ec.publicKey.export({ format: "der", type: "spki" }));
    const sec1Der = ec.privateKey.export({ format: "der", type: "sec1" });
    const pkcs8Der = ec.privateKey.export({ format: "der", type: "pkcs8" });
    expect(
      hex(createPublicKey({ key: sec1Der, format: "der", type: "sec1" }).export({ format: "der" })),
    ).toBe(expected);
    expect(
      hex(
        createPublicKey({ key: pkcs8Der, format: "der", type: "pkcs8" }).export({ format: "der" }),
      ),
    ).toBe(expected);
  });

  it("compares keys by their public half", () => {
    expect(createPublicKey(certificate).equals(createPublicKey(spkiPem))).toBe(true);
    expect(createPublicKey(sec1).equals(createPublicKey(spkiPem))).toBe(true);
    const other = nodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    expect(
      createPublicKey(other.publicKey.export({ format: "pem", type: "spki" })).equals(
        createPublicKey(spkiPem),
      ),
    ).toBe(false);
  });

  it("reads PKCS1 RSA public keys and reports the RSA type", () => {
    const rsa = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 1024 });
    const pkcs1 = rsa.publicKey.export({ format: "pem", type: "pkcs1" });
    const key = createPublicKey(pkcs1);
    expect(key.asymmetricKeyType).toBe("rsa");
    expect(hex(key.export({ format: "der" }))).toBe(
      hex(rsa.publicKey.export({ format: "der", type: "spki" })),
    );
    const pkcs1Der = rsa.publicKey.export({ format: "der", type: "pkcs1" });
    expect(
      hex(
        createPublicKey({ key: pkcs1Der, format: "der", type: "pkcs1" }).export({ format: "der" }),
      ),
    ).toBe(hex(key.export({ format: "der" })));
  });

  it("reports the ed25519 type of an Ed25519 public key", () => {
    const ed = nodeCrypto.generateKeyPairSync("ed25519");
    expect(
      createPublicKey(ed.publicKey.export({ format: "pem", type: "spki" })).asymmetricKeyType,
    ).toBe("ed25519");
  });

  it("copies a key object into a public key object", () => {
    const copy = createPublicKey(createPublicKey(spkiPem));
    expect(copy).toBeInstanceOf(KeyObject);
    expect(copy.type).toBe("public");
  });

  it("throws for the forms it does not implement", () => {
    expect(() => createPublicKey("not a key")).toThrow(/unsupported key form/);
    expect(() => createPrivateKey("not a key")).toThrow(/unsupported key form/);
    expect(() => createPrivateKey(spkiPem)).toThrow(/unsupported key form/);
    expect(() => createPublicKey(spkiPem).export({ format: "jwk" })).toThrow(
      /only pem and der spki/,
    );
  });
});

describe("operations that stay unavailable", () => {
  it("throws from every unavailable operation", () => {
    for (const name of [
      "createSign",
      "createVerify",
      "createCipheriv",
      "createDecipheriv",
      "pbkdf2Sync",
      "scryptSync",
      "generateKeyPairSync",
      "createSecretKey",
      "createECDH",
      "publicEncrypt",
      "privateDecrypt",
      "sign",
      "verify",
    ] as const) {
      expect(() => {
        shim[name]();
      }).toThrow(`crypto.${name} is not available in the browser shim`);
    }
    expect(() => new X509Certificate()).toThrow(/X509Certificate is not available/);
  });
});
