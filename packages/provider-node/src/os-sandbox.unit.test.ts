import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createNodeProvider } from "./node-provider.ts";
import { buildBubblewrapArgs, buildSeatbeltProfile, createOsSandbox } from "./os-sandbox.ts";

const DECODER = new TextDecoder();
const tempDirs: string[] = [];

function freshDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  tempDirs.push(dir);

  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("OS-level process and network sandboxing", () => {
  it("builds Seatbelt and bubblewrap confinement specs reflecting root, extraReadPaths, and allowNetwork", () => {
    const root = freshDir("os-spec-root-");
    const extraFile = path.join(freshDir("os-spec-extra-"), "helper.ts");
    writeFileSync(extraFile, "export const ok = true;\n");

    const lockedSeatbelt = buildSeatbeltProfile({
      root,
      allowNetwork: false,
      extraReadPaths: [extraFile],
    });
    expect(lockedSeatbelt).toContain("(deny network*)");
    expect(lockedSeatbelt).toContain("(deny file-write*)");
    expect(lockedSeatbelt).toContain(`(allow file-write* (subpath "${root}"))`);
    expect(lockedSeatbelt).toContain(`(literal "${extraFile}")`);

    const netSeatbelt = buildSeatbeltProfile({ root, allowNetwork: true });
    expect(netSeatbelt).not.toContain("(deny network*)");

    const lockedBwrap = buildBubblewrapArgs(
      { root, allowNetwork: false, extraReadPaths: [extraFile] },
      "/bin/sh",
      ["-c", "echo hi"],
    );
    expect(lockedBwrap).toContain("--unshare-net");
    expect(lockedBwrap).toContain("--bind");
    expect(lockedBwrap).toContain(root);
    expect(lockedBwrap).toContain("--ro-bind");
    expect(lockedBwrap).toContain(extraFile);

    const netBwrap = buildBubblewrapArgs({ root, allowNetwork: true }, "/bin/sh", [
      "-c",
      "echo hi",
    ]);
    expect(netBwrap).not.toContain("--unshare-net");
  });

  it("supports osSandbox: 'off' without wrapping commands", () => {
    const root = freshDir("os-off-");
    const sandbox = createOsSandbox({ root, allowNetwork: false, mode: "off" });
    expect(sandbox.active).toBe(false);
    expect(sandbox.backend).toBe("none");
    expect(sandbox.wrapCommand("echo", ["ok"])).toEqual({ file: "echo", args: ["ok"] });
  });

  it("enforces root filesystem and network confinement at the OS kernel boundary when active", () => {
    const root = freshDir("os-confined-root-");
    const outsideDir = freshDir("os-confined-outside-");
    const secretFile = path.join(outsideDir, "secret.txt");
    const allowedExtraFile = path.join(outsideDir, "allowed-read.txt");
    const forbiddenWrite = path.join(outsideDir, "escaped-write.txt");
    writeFileSync(secretFile, "outside-secret-token");
    writeFileSync(allowedExtraFile, "permitted-extra-read");

    const locked = createNodeProvider({
      root,
      allowExec: true,
      allowNetwork: false,
      extraReadPaths: [allowedExtraFile],
    });
    try {
      const env = { PATH: `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin` };

      // Writes inside root always succeed.
      const insideWrite = locked.sync.exec.run({
        command: {
          kind: "program",
          file: process.execPath,
          args: [
            "-e",
            `require('node:fs').writeFileSync(${JSON.stringify(path.join(root, "ok.txt"))}, 'inside')`,
          ],
        },
        cwd: root,
        env,
        stdout: { kind: "capture" },
        stderr: { kind: "capture" },
      });
      expect(insideWrite.status).toBe(0);

      if (locked.osSandbox?.active === true) {
        // Writing outside the root must never reach the host filesystem (Seatbelt denies the syscall directly; bubblewrap isolates /tmp in a private ephemeral tmpfs).
        const outsideWriteAttempt = locked.sync.exec.run({
          command: {
            kind: "program",
            file: process.execPath,
            args: [
              "-e",
              `require('node:fs').writeFileSync(${JSON.stringify(forbiddenWrite)}, 'bad')`,
            ],
          },
          cwd: root,
          env,
          stdout: { kind: "capture" },
          stderr: { kind: "capture" },
        });
        if (locked.osSandbox.backend === "seatbelt") {
          expect(outsideWriteAttempt.status).not.toBe(0);
        }
        expect(existsSync(forbiddenWrite)).toBe(false);

        // Overwriting a read-only host file outside the root must fail at the kernel boundary on both Seatbelt and bubblewrap.
        const readOnlyWriteAttempt = locked.sync.exec.run({
          command: {
            kind: "program",
            file: process.execPath,
            args: [
              "-e",
              `require('node:fs').writeFileSync(${JSON.stringify(allowedExtraFile)}, 'tampered')`,
            ],
          },
          cwd: root,
          env,
          stdout: { kind: "capture" },
          stderr: { kind: "capture" },
        });
        expect(readOnlyWriteAttempt.status).not.toBe(0);
        expect(readFileSync(allowedExtraFile, "utf8")).toBe("permitted-extra-read");

        // Reading ungranted host files outside --root must fail on macOS Seatbelt / masked tmpfs.
        const outsideReadAttempt = locked.sync.exec.run({
          command: {
            kind: "program",
            file: process.execPath,
            args: [
              "-e",
              `console.log(require('node:fs').readFileSync(${JSON.stringify(secretFile)}, 'utf8'))`,
            ],
          },
          cwd: root,
          env,
          stdout: { kind: "capture" },
          stderr: { kind: "capture" },
        });
        expect(outsideReadAttempt.status).not.toBe(0);
        expect(DECODER.decode(outsideReadAttempt.stdout)).not.toContain("outside-secret-token");

        // Granted extraReadPaths allow reading that file while still forbidding writing to it.
        const allowedRead = locked.sync.exec.run({
          command: {
            kind: "program",
            file: process.execPath,
            args: [
              "-e",
              `process.stdout.write(require('node:fs').readFileSync(${JSON.stringify(allowedExtraFile)}, 'utf8'))`,
            ],
          },
          cwd: root,
          env,
          stdout: { kind: "capture" },
          stderr: { kind: "capture" },
        });
        expect(allowedRead.status).toBe(0);
        expect(DECODER.decode(allowedRead.stdout)).toBe("permitted-extra-read");

        // Network sockets are denied when allowNetwork is false.
        const blockedNet = locked.sync.exec.run({
          command: {
            kind: "program",
            file: process.execPath,
            args: [
              "-e",
              "const net=require('node:net'); const s=net.connect(80,'1.1.1.1'); s.on('error', e => { process.stdout.write(e.code || e.message); process.exit(2); });",
            ],
          },
          cwd: root,
          env,
          stdout: { kind: "capture" },
          stderr: { kind: "capture" },
        });
        expect(blockedNet.status).not.toBe(0);
      }
    } finally {
      locked.endConnection();
    }

    // With allowNetwork: true, loopback HTTP works while root write confinement still holds.
    const networked = createNodeProvider({ root, allowExec: true, allowNetwork: true });
    try {
      const env = { PATH: `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin` };
      const listenRes = networked.sync.exec.run({
        command: {
          kind: "program",
          file: process.execPath,
          args: [
            "-e",
            "const http=require('node:http'); const srv=http.createServer(); srv.listen(0,'127.0.0.1',()=>{ console.log(srv.address().port); srv.close(); });",
          ],
        },
        cwd: root,
        env,
        stdout: { kind: "capture" },
        stderr: { kind: "capture" },
      });
      expect(listenRes.status).toBe(0);
      expect(Number(DECODER.decode(listenRes.stdout).trim())).toBeGreaterThan(0);
    } finally {
      networked.endConnection();
    }
  });
});
