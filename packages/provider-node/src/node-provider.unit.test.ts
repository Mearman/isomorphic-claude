import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { TLSSocket } from "node:tls";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runConformance } from "providers-contract/conformance.ts";
import { pollUntil } from "providers-contract/polling.ts";
import { isProviderError } from "providers-contract/errors.ts";
import { MAX_OUTPUT_BYTES } from "./node-exec.ts";
import { createNodeProvider } from "./node-provider.ts";

const directories: string[] = [];

/** A fresh real directory the test may use and that is removed afterwards. */
function temporaryDirectory(): string {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "provider-node-")));
  directories.push(directory);

  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

runConformance("the node provider", () => {
  const root = temporaryDirectory();
  const provider = createNodeProvider({ root, allowExec: true, allowNetwork: true });

  return { provider: provider.async, root, close: provider.endConnection };
});

describe("the node provider's background processes", () => {
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin" };
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);

      return true;
    } catch {
      return false;
    }
  };
  const settle = async (until: () => boolean): Promise<boolean> => pollUntil(until, (done) => done);
  const firstLine = async (
    provider: Readonly<ReturnType<typeof createNodeProvider>>,
    id: string,
  ): Promise<string> =>
    pollUntil(
      () =>
        new TextDecoder().decode(
          provider.sync.exec.read({ id, cursor: { stdout: 0, stderr: 0 } }).stdout,
        ),
      (text) => text.includes("\n"),
    );

  it("signal reaches what the program started", async () => {
    const root = temporaryDirectory();
    const provider = createNodeProvider({ root, allowExec: true });
    const { id } = provider.sync.exec.start({
      command: { kind: "shell", line: "sleep 30 & echo $!; wait" },
      cwd: root,
      env,
      endStdin: true,
    });
    const child = Number((await firstLine(provider, id)).trim());

    expect(alive(child)).toBe(true);
    provider.sync.exec.signal({ id, signal: "SIGKILL" });

    expect(await settle(() => !alive(child))).toBe(true);
    provider.endConnection();
  });

  it("signal does not orphan a child forked as output arrives", async () => {
    const root = temporaryDirectory();
    const provider = createNodeProvider({ root, allowExec: true });
    try {
      await Array.from({ length: 15 }).reduce<Promise<void>>(async (previous) => {
        await previous;
        const { id } = provider.sync.exec.start({
          command: { kind: "shell", line: "echo first; sleep 30" },
          cwd: root,
          env,
          endStdin: true,
        });
        await firstLine(provider, id);
        provider.sync.exec.signal({ id, signal: "SIGKILL" });
        const exited = await pollUntil(
          () => provider.sync.exec.read({ id, cursor: { stdout: 0, stderr: 0 } }),
          (result) => result.exit !== null && result.end,
        );
        expect(exited.exit).toEqual({ status: null, signal: "SIGKILL" });
        provider.sync.exec.release({ id });
      }, Promise.resolve());
    } finally {
      provider.endConnection();
    }
  });

  it("endConnection kills what still runs and forgets every process", async () => {
    const root = temporaryDirectory();
    const provider = createNodeProvider({ root, allowExec: true });
    const { id } = provider.sync.exec.start({
      command: { kind: "shell", line: "echo $$; exec sleep 30" },
      cwd: root,
      env,
      endStdin: true,
    });
    const pid = Number((await firstLine(provider, id)).trim());
    provider.endConnection();

    expect(await settle(() => !alive(pid))).toBe(true);
    expect(() => provider.sync.exec.read({ id, cursor: { stdout: 0, stderr: 0 } })).toThrow(
      /no such process/,
    );
  });

  it("refuses a program outside the confined working directory", () => {
    const root = temporaryDirectory();
    const provider = createNodeProvider({ root, allowExec: true });

    expect(() =>
      provider.sync.exec.start({
        command: { kind: "shell", line: "true" },
        cwd: "/",
        env,
        endStdin: true,
      }),
    ).toThrow(/permission denied/);
  });
});

describe("the node provider's confinement", () => {
  const code = async (promise: Readonly<Promise<unknown>>): Promise<string> => {
    try {
      await promise;
    } catch (error) {
      return isProviderError(error) ? error.data.code : "other";
    }

    return "none";
  };

  it("refuses a path outside the root, including one that reaches out through a symlink", async () => {
    const root = temporaryDirectory();
    const outside = temporaryDirectory();
    symlinkSync(outside, path.join(root, "escape"));
    const { async: provider } = createNodeProvider({ root });

    expect(await code(provider.fs.readFile({ path: path.join(outside, "x") }))).toBe("EACCES");
    expect(
      await code(provider.fs.readFile({ path: `${root}/../${path.basename(outside)}/x` })),
    ).toBe("EACCES");
    expect(
      await code(
        provider.fs.writeFile({
          path: path.join(root, "escape", "x"),
          data: Uint8Array.of(),
          flag: "w",
        }),
      ),
    ).toBe("EACCES");
    expect(await code(provider.fs.mkdir({ path: path.join(root, "ok"), recursive: false }))).toBe(
      "none",
    );
  });

  it("lets a program ask what the root's ancestors are, and nothing more of them", async () => {
    const root = temporaryDirectory();
    const { async: provider } = createNodeProvider({ root });
    const parent = path.dirname(root);

    expect(await code(provider.fs.stat({ path: parent, follow: false }))).toBe("none");
    expect(await code(provider.fs.realpath({ path: parent }))).toBe("none");
    expect(await code(provider.fs.readdir({ path: parent }))).toBe("EACCES");
    expect(
      await code(provider.fs.stat({ path: path.join(parent, "sibling"), follow: false })),
    ).toBe("EACCES");
    expect(
      await code(provider.fs.readFile({ path: path.join(root, "..", path.basename(parent)) })),
    ).toBe("EACCES");
  });

  it("refuses to run programs unless they were allowed, and a working directory outside the root", async () => {
    const root = temporaryDirectory();
    const request = {
      command: { kind: "shell", line: "true" },
      cwd: root,
      env: {},
      stdout: { kind: "discard" },
      stderr: { kind: "discard" },
    } as const;

    expect(await code(createNodeProvider({ root }).async.exec.run(request))).toBe("other");
    expect(
      await code(
        createNodeProvider({ root, allowExec: true }).async.exec.run({ ...request, cwd: tmpdir() }),
      ),
    ).toBe("EACCES");
  });
});

describe("the node provider's one-shot output bound", () => {
  it("stops a run that writes past the memory bound and fails the call with EIO", () => {
    const root = temporaryDirectory();
    const provider = createNodeProvider({ root, allowExec: true });
    const run = (): unknown =>
      provider.sync.exec.run({
        command: { kind: "shell", line: `head -c ${String(MAX_OUTPUT_BYTES + 1)} /dev/zero` },
        cwd: root,
        env: { PATH: "/usr/bin:/bin" },
        stdout: { kind: "capture" },
        stderr: { kind: "capture" },
      });

    expect(run).toThrow(/i\/o error/);
    provider.endConnection();
  });

  it("returns the whole output of a run that stays within the bound", () => {
    const root = temporaryDirectory();
    const provider = createNodeProvider({ root, allowExec: true });
    const WRITTEN = 1024 * 1024;
    const result = provider.sync.exec.run({
      command: { kind: "shell", line: `head -c ${String(WRITTEN)} /dev/zero; echo done` },
      cwd: root,
      env: { PATH: "/usr/bin:/bin" },
      stdout: { kind: "capture" },
      stderr: { kind: "capture" },
    });

    expect(result.status).toBe(0);
    expect(result.stdout.length).toBe(WRITTEN + "done\n".length);
    provider.endConnection();
  });
});

describe("the node provider's network", () => {
  /** A certificate authority, a server certificate for 127.0.0.1 and a client certificate it signed, made for the test with openssl, and the client key also encrypted with a passphrase. */
  function certificates(): Record<
    "ca" | "serverCert" | "serverKey" | "clientCert" | "clientKey" | "clientKeyEncrypted",
    string
  > {
    const directory = temporaryDirectory();
    const openssl = (...args: readonly string[]): void => {
      const result = spawnSync("openssl", args, { cwd: directory, encoding: "utf8" });
      if (result.status !== 0) throw new Error(`openssl ${args[0] ?? ""}: ${result.stderr}`);
    };
    writeFileSync(path.join(directory, "server.ext"), "subjectAltName=IP:127.0.0.1\n");
    openssl(
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      "ca.key",
      "-out",
      "ca.pem",
      "-days",
      "1",
      "-subj",
      "/CN=test-ca",
    );
    for (const name of ["server", "client"]) {
      openssl(
        "req",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        `${name}.key`,
        "-out",
        `${name}.csr`,
        "-subj",
        `/CN=test-${name}`,
      );
      openssl(
        "x509",
        "-req",
        "-in",
        `${name}.csr`,
        "-CA",
        "ca.pem",
        "-CAkey",
        "ca.key",
        "-CAcreateserial",
        "-out",
        `${name}.pem`,
        "-days",
        "1",
        ...(name === "server" ? ["-extfile", "server.ext"] : []),
      );
    }
    openssl(
      "pkey",
      "-in",
      "client.key",
      "-aes256",
      "-out",
      "client-encrypted.key",
      "-passout",
      "pass:test-passphrase",
    );
    const read = (name: string): string => readFileSync(path.join(directory, name), "utf8");

    return {
      ca: read("ca.pem"),
      serverCert: read("server.pem"),
      serverKey: read("server.key"),
      clientCert: read("client.pem"),
      clientKey: read("client.key"),
      clientKeyEncrypted: read("client-encrypted.key"),
    };
  }

  /** Reads an exchange to its end and gives its status and body, or the code it failed with. */
  async function outcome(
    provider: Readonly<ReturnType<typeof createNodeProvider>>,
    id: string,
  ): Promise<string> {
    let body = "";
    let cursor = 0;
    const last = await pollUntil(
      () => {
        const read = provider.sync.net.response({ id, cursor });
        body += new TextDecoder().decode(read.body);
        cursor = read.cursor;

        return read;
      },
      (read) => read.end || read.error !== null,
    );

    return last.error === null ? `${String(last.head?.status)} ${body}` : last.error.code;
  }

  it("refuses every connection without allowNetwork and says so in its host information", async () => {
    const provider = createNodeProvider({ root: temporaryDirectory() });

    expect(provider.sync.process.info({}).network).toBe(false);
    await expect(
      provider.async.net.fetch({
        url: "http://127.0.0.1:9/",
        method: "GET",
        headers: [],
        decompress: true,
      }),
    ).rejects.toMatchObject({ data: { code: "EACCES" } });
  });

  it("shows a client certificate, with a key encrypted by a passphrase, to a server that requires one, and trusts the CA set it is given", async () => {
    const pki = certificates();
    const server = createHttpsServer(
      {
        cert: pki.serverCert,
        key: pki.serverKey,
        ca: pki.ca,
        requestCert: true,
        rejectUnauthorized: true,
      },
      (request, response) => {
        const { socket } = request;
        const name = socket instanceof TLSSocket ? socket.getPeerCertificate().subject.CN : "none";
        response.end(`client ${String(name)}`);
      },
    );
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const provider = createNodeProvider({ root: temporaryDirectory(), allowNetwork: true });
    const ask = async (tls: Readonly<Record<string, unknown>>): Promise<string> =>
      outcome(
        provider,
        provider.sync.net.fetch({
          url: `https://127.0.0.1:${String(port)}/`,
          method: "GET",
          headers: [],
          tls,
          decompress: true,
        }).id,
      );
    try {
      const results = [
        await ask({ ca: [pki.ca] }),
        await ask({ ca: [pki.ca], cert: pki.clientCert, key: pki.clientKey }),
        await ask({
          ca: [pki.ca],
          cert: pki.clientCert,
          key: pki.clientKeyEncrypted,
          passphrase: "test-passphrase",
        }),
        await ask({ cert: pki.clientCert, key: pki.clientKey }),
      ];

      expect(results[0]).not.toMatch(/^200 /u);
      expect(results.slice(1, 3)).toEqual(["200 client test-client", "200 client test-client"]);
      expect(results[3]).toMatch(/CERT|SIGNATURE|ISSUER/u);
    } finally {
      provider.endConnection();
      server.close();
    }
  });

  it("tunnels an https exchange through a proxy with CONNECT", async () => {
    const pki = certificates();
    const origin = createHttpsServer(
      { cert: pki.serverCert, key: pki.serverKey },
      (_request, response) => {
        response.end("through the tunnel");
      },
    );
    const tunnels: string[] = [];
    const proxy = createHttpServer();
    proxy.on("connect", (request: Readonly<{ url?: string }>, client: Socket) => {
      tunnels.push(request.url ?? "");
      const [host = "", port = ""] = (request.url ?? "").split(":");
      const upstream = connect(Number(port), host, () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.pipe(client);
        client.pipe(upstream);
      });
    });
    const portOf = async (
      server: Readonly<{
        listen: (port: number, host: string, done: () => void) => unknown;
        address: () => unknown;
      }>,
    ): Promise<number> => {
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      const port: unknown =
        typeof address === "object" && address !== null ? Reflect.get(address, "port") : 0;

      return typeof port === "number" ? port : 0;
    };
    const originPort = await portOf(origin);
    const proxyPort = await portOf(proxy);
    const provider = createNodeProvider({ root: temporaryDirectory(), allowNetwork: true });
    try {
      const { id } = provider.sync.net.fetch({
        url: `https://127.0.0.1:${String(originPort)}/`,
        method: "GET",
        headers: [],
        tls: { ca: [pki.ca] },
        proxy: `http://127.0.0.1:${String(proxyPort)}`,
        decompress: true,
      });

      expect(await outcome(provider, id)).toBe("200 through the tunnel");
      expect(tunnels).toEqual([`127.0.0.1:${String(originPort)}`]);
    } finally {
      provider.endConnection();
      origin.close();
      proxy.close();
    }
  });
});
