import { spawnSync as nodeSpawnSync } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";
import { SHIM_MARKER } from "provider-memory/shim-program.ts";
import {
  ChildProcess,
  exec,
  execFile,
  execFileSync,
  execSync,
  fork,
  spawn,
  spawnSync,
} from "./child_process.ts";
import type { SpawnOptions } from "./child_process.ts";
import fs from "./fs.ts";
import {
  realDirectory,
  removeRealDirectories,
  realShell,
  run,
  shell,
  vfsDirectory,
} from "./child_process/test-support.ts";
import { promisify } from "./util.ts";

afterAll(removeRealDirectories);

describe("the shell against the real sh", () => {
  const scripts: [string, string][] = [
    [
      "redirect, cat, stderr and exit status",
      "echo hi > o.txt && cat o.txt; echo err 1>&2; exit 3",
    ],
    ["lists with && and ||", "echo a; echo b && echo c || echo d; false || echo e; true && echo f"],
    [
      "quoting and escapes",
      "echo 'single $x  quoted' \"double  quoted\" plain\\ escaped 'a'\"b\"c",
    ],
    ["variables and defaults", "X=5; echo $X ${X} ${Y:-fallback} ${X:-no}"],
    ["command substitution", "echo $(echo inner) pre$(echo mid)post"],
    ["the status of the last command", "false; echo $?; true; echo $?"],
    [
      "appending and reading redirections",
      "echo one > f; echo two >> f; cat f; cat < f; echo gone > /dev/null; echo errtext 2>&1",
    ],
    ["cd and ls", "mkdir -p a/b && cd a/b && touch here && ls"],
    [
      "test and [",
      "test -d . && echo dir; [ -f nothing ] || echo nofile; [ a = a ] && echo same; [ a != b ] && echo diff; [ -e . ] && echo exists",
    ],
    ["export", "export FOO=bar; echo $FOO"],
    ["comments and newlines", "# a comment\necho after comment\necho second"],
    ["exit stops the script", "echo before; exit 4; echo never"],
    ["a missing command", "nonexistent-command-xyz arg; echo $?"],
    [
      "printf and head",
      "printf '%s-%d\\n' a 5 > h.txt; printf 'l1\\nl2\\nl3\\n' > l.txt; cat h.txt; head -n 2 l.txt",
    ],
    ["touch, ls and rm", "touch t1 t2; ls; rm t1; ls"],
  ];

  for (const [name, script] of scripts) {
    it(`gives the same status and standard output for: ${name}`, () => {
      const shim = shell(script, vfsDirectory());
      const real = realShell(script, realDirectory());
      expect(shim.status).toBe(real.status);
      expect(shim.stdout).toBe(real.stdout);
    });
  }

  it("sends redirected error output the way the real shell does", () => {
    const script = "echo err 1>&2; echo out";
    const shim = shell(script, vfsDirectory());
    const real = realShell(script, realDirectory());
    expect([shim.stdout, shim.stderr]).toEqual([real.stdout, real.stderr]);
  });
});

describe("the shell on its own terms", () => {
  it("writes redirected output to a file that exists afterwards", () => {
    const base = vfsDirectory();
    shell("echo written > sub/dir/out.txt", base);
    expect(fs.readFileSync(`${base}/sub/dir/out.txt`, "utf8")).toBe("written\n");
    shell("echo more >> sub/dir/out.txt", base);
    expect(fs.readFileSync(`${base}/sub/dir/out.txt`, "utf8")).toBe("written\nmore\n");
  });

  it("reads input from a file with < and discards output sent to /dev/null", () => {
    const base = vfsDirectory({ "in.txt": "from file\n" });
    expect(shell("cat < in.txt", base).stdout).toBe("from file\n");
    expect(shell("echo hidden > /dev/null; echo shown", base).stdout).toBe("shown\n");
    expect(shell("echo to-null 2>/dev/null", base).stdout).toBe("to-null\n");
  });

  it("applies leading assignments to the program's environment only", () => {
    const base = vfsDirectory();
    expect(shell("GREETING=hello env", base).stdout).toContain("GREETING=hello\n");
    expect(shell("GREETING=hello; echo $GREETING", base).stdout).toBe("hello\n");
  });

  it("expands from the spawn environment and treats unset variables as empty", () => {
    const result = spawnSync("sh", ["-c", "echo [$FROM_OPTIONS] [$UNSET_VARIABLE]"], {
      cwd: vfsDirectory(),
      env: { FROM_OPTIONS: "value" },
      encoding: "utf8",
    });
    expect(result.stdout).toBe("[value] []\n");
  });

  it("runs source, eval, unset, command -v and type", () => {
    const base = vfsDirectory({ "lib.sh": "SOURCED=yes\necho from-lib\n" });
    expect(shell("source lib.sh; echo $SOURCED", base).stdout).toBe("from-lib\nyes\n");
    expect(shell(". lib.sh", base).stdout).toBe("from-lib\n");
    expect(shell("eval echo evaluated", base).stdout).toBe("evaluated\n");
    expect(shell("V=1; unset V; echo [$V]", base).stdout).toBe("[]\n");
    expect(shell("command -v echo", base).stdout).toBe("echo\n");
    expect(shell("command -v nonexistent-xyz", base).status).toBe(1);
    expect(shell("type echo", base).status).toBe(0);
    expect(shell("type nonexistent-xyz", base).status).toBe(1);
  });

  it("ignores the builtins that only configure a shell", () => {
    expect(
      shell("set -e; shopt -s x; umask 022; trap '' INT; echo ok", vfsDirectory()).stdout,
    ).toBe("ok\n");
  });

  it("runs a nested shell with -c and login flags, with its own environment", () => {
    const base = vfsDirectory();
    expect(shell("bash -c 'echo nested'", base).stdout).toBe("nested\n");
    expect(shell("/bin/sh -l -c 'echo login'", base).stdout).toBe("login\n");
    expect(shell("export A=1; bash -c 'export A=2'; echo $A", base).stdout).toBe("1\n");
    expect(
      spawnSync("bash", ["-l", "-c", "echo top"], { cwd: base, encoding: "utf8" }).stdout,
    ).toBe("top\n");
    expect(spawnSync("/bin/bash", ["script.sh"], { cwd: base, encoding: "utf8" }).status).toBe(127);
    fs.writeFileSync(`${base}/script.sh`, "echo from script $1\n");
    expect(
      spawnSync("/bin/bash", ["script.sh", "arg"], { cwd: base, encoding: "utf8" }).stdout,
    ).toBe("from script arg\n");
  });

  it("reports a failing cd and a missing command", () => {
    const base = vfsDirectory();
    const failed = shell("cd nowhere; echo $?", base);
    expect(failed.stdout).toBe("1\n");
    expect(failed.stderr).toBe("bash: cd: nowhere: No such file or directory\n");
    const missing = shell("nothing-here", base);
    expect(missing.status).toBe(127);
    expect(missing.stderr).toBe("bash: nothing-here: command not found\n");
  });

  it("feeds the output of each stage of a pipeline to the next", () => {
    expect(shell("echo a | cat", vfsDirectory()).stdout).toBe("a\n");
    expect(shell("printf 'b\\na\\nb\\n' | sort | uniq -c", vfsDirectory()).stdout).toBe(
      "      1 a\n      2 b\n",
    );
  });

  it("reports an error thrown by a program as that program's failure", () => {
    const result = shell("cat; printf", vfsDirectory());
    expect(result.stderr).toContain("printf: printf: missing format operand");
    expect(result.status).toBe(1);
  });

  it("reports a syntax error on standard error with status 2", () => {
    const result = shell("echo x >", vfsDirectory());
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("syntax error");
  });
});

describe("coreutils, git, ps and tmux stubs", () => {
  it("echoes, with and without a newline, and prints working directory and environment", () => {
    const base = vfsDirectory();
    expect(run("echo", ["a", "b"], base).stdout).toBe("a b\n");
    expect(run("echo", ["-n", "a", "b"], base).stdout).toBe("a b");
    expect(run("pwd", [], base).stdout).toBe(`${base}\n`);
    expect(spawnSync("env", [], { cwd: base, env: { ONE: "1" }, encoding: "utf8" }).stdout).toBe(
      "ONE=1\n",
    );
  });

  it("formats with printf, substituting %s and %d and expanding \\n and \\t", () => {
    expect(run("printf", ["%s=%d\\t|\\n", "a", "5"], vfsDirectory()).stdout).toBe("a=5\t|\n");
  });

  it("reads files and standard input with cat, reporting a missing file", () => {
    const base = vfsDirectory({ "f.txt": "content\n" });
    expect(run("cat", ["f.txt"], base).stdout).toBe("content\n");
    const missing = run("cat", ["none.txt"], base);
    expect([missing.status, missing.stderr]).toEqual([
      1,
      "cat: none.txt: No such file or directory\n",
    ]);
    expect(spawnSync("cat", [], { cwd: base, input: "piped in", encoding: "utf8" }).stdout).toBe(
      "piped in",
    );
  });

  it("lists directories and files, reporting a missing path", () => {
    const base = vfsDirectory({ "b.txt": "", "a.txt": "", "d/x": "" });
    expect(run("ls", [], base).stdout).toBe("a.txt\nb.txt\nd\n");
    expect(run("ls", ["d"], base).stdout).toBe("x\n");
    expect(run("ls", ["a.txt"], base).stdout).toBe("a.txt\n");
    const missing = run("ls", ["none"], base);
    expect([missing.status, missing.stderr]).toEqual([
      2,
      "ls: cannot access 'none': No such file or directory\n",
    ]);
  });

  it("makes, touches and removes paths", () => {
    const base = vfsDirectory();
    expect(run("mkdir", ["-p", "a/b/c"], base).status).toBe(0);
    expect(fs.statSync(`${base}/a/b/c`).isDirectory()).toBe(true);
    const failed = run("mkdir", ["x/y"], base);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toMatch(/^mkdir: ENOENT/);
    run("touch", ["t"], base);
    expect(fs.existsSync(`${base}/t`)).toBe(true);
    expect(run("rm", ["-rf", "a"], base).status).toBe(0);
    expect(fs.existsSync(`${base}/a`)).toBe(false);
    expect(run("rm", ["-f", "absent"], base).status).toBe(0);
    expect(run("rm", ["absent"], base).status).toBe(1);
  });

  it("takes the first lines and counts lines, words and characters", () => {
    const base = vfsDirectory({ "t.txt": "one two\nthree\nfour\n" });
    expect(run("head", ["-n", "2", "t.txt"], base).stdout).toBe("one two\nthree\n");
    expect(run("head", ["t.txt"], base).stdout).toBe("one two\nthree\nfour\n");
    expect(run("wc", ["-l", "t.txt"], base).stdout).toBe("3 t.txt\n");
    expect(run("wc", ["-lw"], base).stdout).toBe("0 0\n");
    expect(run("wc", ["t.txt"], base).stdout).toBe("3 4 19 t.txt\n");
  });

  it("describes files with od, stat and file", () => {
    const base = vfsDirectory({ "s.txt": "x\n", "e.txt": "" });
    expect(run("od", ["-An", "-tx1", "s.txt"], base).stdout).toBe(" 78 0a\n");
    expect(run("od", ["-c", "s.txt"], base).stdout).toBe("0000000   x  \\n\n0000002\n");
    expect(run("stat", ["-c", "%s %n", "s.txt"], base).stdout).toBe("2 s.txt\n");
    expect(run("file", ["s.txt"], base).stdout).toBe("s.txt: ASCII text\n");
    expect(run("file", ["-b", "e.txt"], base).stdout).toBe("empty\n");
    expect(run("file", ["--mime-type", "s.txt"], base).stdout).toBe("s.txt: text/plain\n");
  });

  it("answers true, false and : by status", () => {
    const base = vfsDirectory();
    expect([
      run("true", [], base).status,
      run("false", [], base).status,
      run(":", [], base).status,
    ]).toEqual([0, 1, 0]);
  });

  it("reports that git, ps and tmux are not available the way the real ones would", () => {
    const base = vfsDirectory();
    expect(run("git", ["--version"], base).stdout).toBe("git version 2.45.0 (shim)\n");
    expect(run("git", ["ls-files"], base).status).toBe(1);
    const status = run("git", ["status"], base);
    expect([status.status, status.stderr]).toEqual([
      128,
      "fatal: not a git repository (or any of the parent directories): .git\n",
    ]);
    expect(run("ps", ["-o", "lstart=", "-p", "1"], base).stdout).toMatch(
      /^\w{3} \w{3} \d+ [\d:]+ \d{4}\n$/,
    );
    expect(run("ps", [], base).status).toBe(1);
    const tmux = run("tmux", ["ls"], base);
    expect([tmux.status, tmux.stderr]).toEqual([
      1,
      "no server running on /tmp/tmux-1000/default\n",
    ]);
  });

  it("runs grep as ripgrep", () => {
    const base = vfsDirectory({ "f.txt": "needle\nhay\n" });
    expect(run("grep", ["needle", "f.txt"], base).stdout).toBe("needle\n");
  });

  it("runs the process's own executable under an argv0 only when embeddedPrograms enables it", () => {
    const base = vfsDirectory({ "f.txt": "needle\nhay\n" });
    const own = globalThis.process.execPath;
    const unconfigured = spawnSync(own, ["needle", "f.txt"], {
      cwd: base,
      argv0: "rg",
      encoding: "utf8",
    });
    expect(unconfigured.status).toBeNull();

    const previousInit = globalThis.__PROCESS_INIT;
    globalThis.__PROCESS_INIT = { ...previousInit, embeddedPrograms: ["rg"] };
    try {
      const embedded = spawnSync(own, ["needle", "f.txt"], {
        cwd: base,
        argv0: "rg",
        encoding: "utf8",
      });
      const plain = spawnSync(own, ["needle", "f.txt"], { cwd: base, encoding: "utf8" });
      const other = spawnSync(`${base}/elsewhere`, ["needle", "f.txt"], {
        cwd: base,
        argv0: "rg",
        encoding: "utf8",
      });

      expect([embedded.status, embedded.stdout]).toEqual([0, "needle\n"]);
      expect(plain.status).toBeNull();
      expect(other.status).toBeNull();
    } finally {
      globalThis.__PROCESS_INIT = previousInit;
    }
  });

  it("runs a script on PATH by its name ahead of the built-in program of that name", () => {
    const base = vfsDirectory({
      "bin/cat": "#!/bin/sh\necho from-the-script\n",
      "f.txt": "text\n",
    });
    const env = { PATH: `${base}/bin` };
    const spawned = spawnSync("cat", ["f.txt"], { cwd: base, env, encoding: "utf8" });
    const typed = spawnSync("sh", ["-c", "cat f.txt; head -1 f.txt"], {
      cwd: base,
      env,
      encoding: "utf8",
    });

    expect([spawned.status, spawned.stdout]).toEqual([0, "from-the-script\n"]);
    expect(typed.stdout).toBe("from-the-script\ntext\n");
  });

  it("runs a program other than a shell given as a path only when that file exists, as a system does", () => {
    const base = vfsDirectory({ "f.txt": "needle\n" });
    const typed = shell(`${base}/gone/rg needle f.txt`, base);

    expect(run(`${base}/gone/rg`, ["needle", "f.txt"], base).status).toBeNull();
    // A shell is the shim's own, found by its name wherever it is asked for.
    expect(run(`${base}/gone/bash`, ["-c", "echo ran"], base).stdout).toBe("ran\n");
    expect([typed.status, typed.stdout, typed.stderr]).toEqual([
      127,
      "",
      `bash: ${base}/gone/rg: No such file or directory\n`,
    ]);
  });

  it("runs a file holding the shim marker as the built-in program of its name, by path", () => {
    const base = vfsDirectory({
      "bin/rg": SHIM_MARKER,
      "bin/no-such-program": SHIM_MARKER,
      "f.txt": "needle\nhay\n",
    });
    const direct = run(`${base}/bin/rg`, ["needle", "f.txt"], base);
    const typed = shell(`${base}/bin/rg needle f.txt`, base);
    const unknown = shell(`${base}/bin/no-such-program`, base);

    expect([direct.status, direct.stdout, direct.stderr]).toEqual([0, "needle\n", ""]);
    expect([typed.status, typed.stdout]).toEqual([0, "needle\n"]);
    expect([unknown.status, unknown.stderr]).toEqual([
      126,
      `bash: ${base}/bin/no-such-program: shim: bad interpreter: No such file or directory\n`,
    ]);
  });
});

describe("ripgrep", () => {
  const files = {
    "a.txt": "alpha\nbeta\nalpha beta\ngamma\n",
    "sub/b.js": "const alpha = 1;\nlet Beta = 2;\n",
    ".hidden": "alpha hidden\n",
    "node_modules/pkg/index.js": "alpha in a dependency\n",
    ".git/config": "alpha in git\n",
    "bin.dat": "alpha\u0000binary\n",
  };

  it("searches a directory, skipping hidden entries, node_modules, .git and binary files", () => {
    const result = run("rg", ["alpha"], vfsDirectory(files));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("a.txt:alpha\n--\na.txt:alpha beta\nsub/b.js:const alpha = 1;\n");
  });

  it("searches hidden entries when asked", () => {
    expect(run("rg", ["--hidden", "-l", "alpha"], vfsDirectory(files)).stdout).toBe(
      ".hidden\na.txt\nsub/b.js\n",
    );
  });

  it("separates non-adjacent matching lines with -- even without context flags", () => {
    expect(run("rg", ["alpha", "a.txt"], vfsDirectory(files)).stdout).toBe(
      "alpha\n--\nalpha beta\n",
    );
  });

  it("prints line numbers, counts and file names", () => {
    const base = vfsDirectory(files);
    expect(run("rg", ["-n", "alpha"], base).stdout).toBe(
      "a.txt:1:alpha\n--\na.txt:3:alpha beta\nsub/b.js:1:const alpha = 1;\n",
    );
    expect(run("rg", ["-c", "alpha"], base).stdout).toBe("a.txt:2\nsub/b.js:1\n");
    expect(run("rg", ["-l", "alpha"], base).stdout).toBe("a.txt\nsub/b.js\n");
    expect(run("rg", ["-n", "alpha", "a.txt"], base).stdout).toBe("1:alpha\n--\n3:alpha beta\n");
  });

  it("ignores case, matches whole words, treats patterns as fixed strings and limits matches", () => {
    const base = vfsDirectory(files);
    expect(run("rg", ["-i", "-l", "BETA"], base).stdout).toBe("a.txt\nsub/b.js\n");
    expect(run("rg", ["-in", "BETA", "a.txt"], base).stdout).toBe("2:beta\n3:alpha beta\n");
    expect(run("rg", ["-w", "alph", "a.txt"], base).status).toBe(1);
    expect(run("rg", ["-F", "a.t", "a.txt"], base).status).toBe(1);
    expect(run("rg", ["a.t", "a.txt"], base).status).toBe(1);
    expect(run("rg", ["-e", "alpha", "-e", "gamma", "a.txt"], base).stdout).toBe(
      "alpha\n--\nalpha beta\ngamma\n",
    );
    expect(run("rg", ["-m", "1", "alpha", "a.txt"], base).stdout).toBe("alpha\n");
  });

  it("prints context lines with separators between groups", () => {
    const base = vfsDirectory({ "c.txt": "1\nhit\n3\n4\n5\n6\nhit\n8\n" });
    expect(run("rg", ["-n", "-A", "1", "hit", "c.txt"], base).stdout).toBe(
      "2:hit\n3-3\n--\n7:hit\n8-8\n",
    );
    expect(run("rg", ["-n", "-B", "1", "hit", "c.txt"], base).stdout).toBe(
      "1-1\n2:hit\n--\n6-6\n7:hit\n",
    );
    expect(run("rg", ["-n", "-C", "1", "hit", "c.txt"], base).stdout).toBe(
      "1-1\n2:hit\n3-3\n--\n6-6\n7:hit\n8-8\n",
    );
  });

  it("filters files with globs and negated globs", () => {
    const base = vfsDirectory(files);
    expect(run("rg", ["-l", "-g", "*.js", "alpha"], base).stdout).toBe("sub/b.js\n");
    expect(run("rg", ["-l", "-g", "!*.js", "alpha"], base).stdout).toBe("a.txt\n");
    expect(run("rg", ["-l", "-g", "sub/**", "alpha"], base).stdout).toBe("sub/b.js\n");
    expect(run("rg", ["-l", "-g", "*.{js,txt}", "alpha"], base).stdout).toBe("a.txt\nsub/b.js\n");
    expect(run("rg", ["-l", "-g", "a.t?t", "alpha"], base).stdout).toBe("a.txt\n");
  });

  it("treats an unmatched brace in a glob as a literal instead of looping", () => {
    expect(run("rg", ["-l", "-g", "*{", "alpha"], vfsDirectory(files)).status).toBe(1);
  });

  it("lists files with --files", () => {
    const base = vfsDirectory(files);
    expect(run("rg", ["--files"], base).stdout).toBe("a.txt\nbin.dat\nsub/b.js\n");
    expect(run("rg", ["--files", "-g", "*.js"], base).stdout).toBe("sub/b.js\n");
    expect(run("rg", ["--files", "nowhere"], base).status).toBe(2);
  });

  it("shows absolute paths when given an absolute path", () => {
    const base = vfsDirectory(files);
    expect(run("rg", ["-l", "gamma", `${base}/a.txt`], base).stdout).toBe(`${base}/a.txt\n`);
    expect(run("rg", ["-l", "gamma", base], base).stdout).toBe(`${base}/a.txt\n`);
  });

  it("matches across lines with --multiline", () => {
    const base = vfsDirectory({ "m.txt": "start\nmiddle\nend\n" });
    expect(run("rg", ["-n", "-U", "start.middle", "m.txt"], base).stdout).toBe("1:start\n");
  });

  it("reports an invalid pattern, a missing path and no match through the status", () => {
    const base = vfsDirectory(files);
    const invalid = run("rg", ["("], base);
    expect(invalid.status).toBe(2);
    expect(invalid.stderr).toMatch(/^regex parse error: /);
    const missing = run("rg", ["alpha", "nowhere"], base);
    expect([missing.status, missing.stderr]).toEqual([
      2,
      "rg: nowhere: No such file or directory (os error 2)\n",
    ]);
    expect(run("rg", ["absent-text"], base).status).toBe(1);
    expect(run("rg", ["--version"], base).stdout).toBe("ripgrep 14.1.1 (shim)\n");
  });

  it("takes the pattern after -- and skips the flags that carry an ignored value", () => {
    const base = vfsDirectory(files);
    expect(
      run("rg", ["-t", "js", "--max-columns", "80", "-l", "--", "gamma", "a.txt"], base).stdout,
    ).toBe("a.txt\n");
  });

  it("refuses a flag that needs a value and has none", () => {
    expect(spawnSync("rg", ["-e"], { cwd: vfsDirectory(files) }).error).toBeInstanceOf(Error);
  });

  it("writes --json events with byte offsets, one JSON object per line, and a summary", () => {
    const base = vfsDirectory({ "j.txt": "héllo world\nnothing\nworld again world\n" });
    const result = run("rg", ["--json", "world", "j.txt"], base);
    expect(result.status).toBe(0);
    const events = result.stdout
      .trimEnd()
      .split("\n")
      .map((line): unknown => JSON.parse(line));
    expect(events.map((event) => (event as { type: string }).type)).toEqual([
      "begin",
      "match",
      "match",
      "end",
      "summary",
    ]);
    expect(events[1]).toEqual({
      type: "match",
      data: {
        path: { text: "j.txt" },
        lines: { text: "héllo world\n" },
        line_number: 1,
        absolute_offset: 0,
        submatches: [{ match: { text: "world" }, start: 7, end: 12 }],
      },
    });
    expect(events[2]).toMatchObject({
      data: {
        line_number: 3,
        absolute_offset: 21,
        submatches: [
          { match: { text: "world" }, start: 0, end: 5 },
          { match: { text: "world" }, start: 12, end: 17 },
        ],
      },
    });
    expect(events[3]).toMatchObject({
      type: "end",
      data: { stats: { searches: 1, matched_lines: 2, matches: 3 } },
    });
    expect(events[4]).toMatchObject({
      type: "summary",
      data: { stats: { searches: 1, matched_lines: 2, matches: 2 } },
    });
  });

  it("shows ./ paths in --json output for a search of the working directory", () => {
    const base = vfsDirectory({ "k.txt": "target\n" });
    const first = run("rg", ["--json", "target"], base).stdout.split("\n")[0];
    expect(JSON.parse(first ?? "")).toEqual({ type: "begin", data: { path: { text: "./k.txt" } } });
  });

  it("prints only a summary for a --json search with no match", () => {
    const result = run("rg", ["--json", "absent"], vfsDirectory({ "k.txt": "target\n" }));
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout.trimEnd())).toMatchObject({
      type: "summary",
      data: { stats: { searches: 1, searches_with_match: 0 } },
    });
  });
});

/** Collects what a child emits, in order, until it closes. */
async function observe(
  child: ChildProcess,
): Promise<{ events: unknown[]; stdout: string; stderr: string }> {
  const events: unknown[] = [];
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: unknown) => {
    stdout += String(chunk);
  });
  child.stderr?.on("data", (chunk: unknown) => {
    stderr += String(chunk);
  });
  child.on("spawn", () => events.push("spawn"));
  child.on("error", (error: Error) => events.push(["error", Reflect.get(error, "code")]));
  child.on("exit", (code: number | null, signal: string | null) =>
    events.push(["exit", code, signal]),
  );

  return new Promise((resolve) => {
    child.on("close", (code: number | null, signal: string | null) => {
      events.push(["close", code, signal]);
      resolve({ events, stdout, stderr });
    });
  });
}

describe("spawn", () => {
  it("runs a program and emits spawn, exit and close, with the output on the streams", async () => {
    const child = spawn("sh", ["-c", "echo one; echo two; echo oops 1>&2; exit 2"], {
      cwd: vfsDirectory(),
    });
    expect(child).toBeInstanceOf(ChildProcess);
    expect(child.pid).toBeGreaterThanOrEqual(4000);
    const seen = await observe(child);
    expect(seen.events).toEqual(["spawn", ["exit", 2, null], ["close", 2, null]]);
    expect(seen.stdout).toBe("one\ntwo\n");
    expect(seen.stderr).toBe("oops\n");
    expect(child.exitCode).toBe(2);
  });

  it("matches the real child process for the events and output of a shell", async () => {
    const script = "echo one; echo two";
    const shim = await observe(spawn("sh", ["-c", script], { cwd: vfsDirectory() }));
    const real = nodeSpawnSync("sh", ["-c", script], { encoding: "utf8" });
    expect(shim.stdout).toBe(real.stdout);
    expect(shim.events.at(-1)).toEqual(["close", real.status, null]);
  });

  it("accepts options in place of the argument list", async () => {
    const child = spawn("pwd", { cwd: vfsDirectory() });
    const seen = await observe(child);
    expect(seen.stdout).toMatch(/^\/cp-case-\d+\n$/);
  });

  it("feeds what was written to standard input to the program, then destroys it", async () => {
    const child = spawn("cat", []);
    child.stdin?.write("first ");
    child.stdin?.end("second");
    const seen = await observe(child);
    expect(seen.stdout).toBe("first second");
    expect(child.stdin?.destroyed).toBe(true);
  });

  it("creates no stream for a standard stream that is not piped", () => {
    const ignored = spawn("true", [], { stdio: "ignore" });
    expect([ignored.stdin, ignored.stdout, ignored.stderr]).toEqual([null, null, null]);
    const mixed = spawn("true", [], { stdio: ["pipe", "inherit", "pipe"] });
    expect(mixed.stdin).not.toBeNull();
    expect(mixed.stdout).toBeNull();
    expect(mixed.stderr).not.toBeNull();
  });

  it("writes the output of a standard stream given as a file descriptor to that file, as the CLI's Bash tool relies on", async () => {
    const dir = vfsDirectory();
    const out = fs.openSync(`${dir}/out.log`, "w");
    const err = fs.openSync(`${dir}/err.log`, "w");
    const child = spawn("bash", ["-c", "echo hello; echo oops >&2"], {
      stdio: ["pipe", out, err],
    });
    expect([child.stdout, child.stderr]).toEqual([null, null]);
    // The CLI closes its copies of the descriptors as soon as the spawn call returns.
    fs.closeSync(out);
    fs.closeSync(err);
    await observe(child);
    expect(fs.readFileSync(`${dir}/out.log`, "utf8")).toBe("hello\n");
    expect(fs.readFileSync(`${dir}/err.log`, "utf8")).toBe("oops\n");
  });

  it("fails an unknown program by ending stdout, stderr and stdin and emitting error then close", async () => {
    const child = spawn("no-such-program", ["x", "y"]);
    const ended: string[] = [];
    child.stdout?.on("end", () => ended.push("stdout"));
    child.stderr?.on("end", () => ended.push("stderr"));
    let failure: unknown;
    child.on("error", (error) => {
      failure = error;
    });
    child.stdout?.resume();
    child.stderr?.resume();
    const seen = await observe(child);
    expect(seen.events).toEqual(["spawn", ["error", "ENOENT"], ["close", -2, null]]);
    expect(failure).toMatchObject({
      code: "ENOENT",
      errno: -2,
      syscall: "spawn no-such-program",
      path: "no-such-program",
      spawnargs: ["x", "y"],
      message: "spawn no-such-program ENOENT",
    });
    expect(ended.sort()).toEqual(["stderr", "stdout"]);
    expect(child.exitCode).toBe(-2);
    expect(child.stdin?.destroyed).toBe(true);
    expect(child.spawnfile).toBe("no-such-program");
    expect(child.spawnargs).toEqual(["no-such-program", "x", "y"]);
  });

  it("replays exit, close and spawn to a listener that attaches after they happened", async () => {
    const child = spawn("true", []);
    await observe(child);
    const late = await new Promise<unknown[]>((resolve) => {
      child.on("close", (code: number, signal: null) => {
        resolve([code, signal]);
      });
    });
    expect(late).toEqual([0, null]);
    const once = await new Promise<unknown[]>((resolve) => {
      child.once("exit", (code: number) => {
        resolve([code]);
      });
    });
    expect(once).toEqual([0]);
    expect(child.listenerCount("exit")).toBe(1);
    expect(child.addListener("spawn", () => undefined)).toBe(child);
  });

  it("offers ref and unref, and kill reports whether there was a program to signal", async () => {
    const child = spawn("true", []);
    expect(child.ref()).toBe(child);
    expect(child.unref()).toBe(child);
    expect(child.connected).toBe(false);
    expect(child.kill()).toBe(true);
    expect(child.killed).toBe(true);
    await observe(child);
    expect(child.kill()).toBe(false);
  });
});

describe("spawnSync, execFileSync and execSync", () => {
  it("returns status and output as text with an encoding and as Buffers without", () => {
    const base = vfsDirectory();
    const text = spawnSync("sh", ["-c", "echo hi > o.txt && cat o.txt; echo err 1>&2; exit 3"], {
      cwd: base,
      encoding: "utf8",
    });
    expect([text.status, text.stdout, text.stderr, text.signal]).toEqual([
      3,
      "hi\n",
      "err\n",
      null,
    ]);
    expect(text.output).toEqual([null, "hi\n", "err\n"]);
    const bytes = spawnSync("echo", ["raw"], { cwd: base });
    expect(Buffer.isBuffer(bytes.stdout)).toBe(true);
    expect(String(bytes.stdout)).toBe("raw\n");
    expect(Buffer.isBuffer(spawnSync("echo", ["x"], { encoding: "buffer" }).stdout)).toBe(true);
  });

  it("runs a command line through a shell with the shell option, as Claude Code starts its hooks", () => {
    const base = vfsDirectory();
    const line = spawnSync("echo hooked >> hook.log; cat hook.log", [], {
      cwd: base,
      encoding: "utf8",
      shell: true,
    });
    const named = spawnSync("echo", ["$((1 + 1))", "words"], {
      cwd: base,
      encoding: "utf8",
      shell: "/bin/bash",
    });
    const unshelled = spawnSync("echo hooked", [], { cwd: base, encoding: "utf8", shell: false });

    expect([line.status, line.stdout]).toEqual([0, "hooked\n"]);
    expect([named.status, named.stdout]).toEqual([0, "2 words\n"]);
    expect(unshelled.error?.message).toContain("ENOENT");
  });

  it("starts a command line through a shell with the shell option", async () => {
    const base = vfsDirectory();
    const child = spawn("echo started; echo again", { cwd: base, shell: true, stdio: "pipe" });
    const chunks: string[] = [];
    child.stdout?.on("data", (chunk: unknown) => {
      chunks.push(String(chunk));
    });
    const code = await new Promise<number | null>((resolve) => {
      child.on("close", resolve);
    });

    expect([code, chunks.join("")]).toEqual([0, "started\nagain\n"]);
  });

  it("reports an unknown program as a null status and an ENOENT error", () => {
    const result = spawnSync("no-such-program", []);
    expect(result.status).toBeNull();
    expect(result.pid).toBe(0);
    expect(result.error).toMatchObject({ code: "ENOENT", syscall: "spawn no-such-program" });
    expect(result.stdout).toEqual(Buffer.from(""));
  });

  it("gives each run its own pid and accepts options in place of the argument list", () => {
    const first = spawnSync("true", []);
    const second = spawnSync("true", { encoding: "utf8" });
    expect(second.pid).toBeGreaterThan(first.pid);
  });

  it("returns standard output from execFileSync and throws for failures", () => {
    const base = vfsDirectory();
    expect(String(execFileSync("echo", ["out"], { cwd: base }))).toBe("out\n");
    expect(execFileSync("echo", ["out"], { cwd: base, encoding: "utf8" })).toBe("out\n");
    expect(execFileSync("echo", { encoding: "utf8" })).toBe("\n");
    let failure: unknown;
    try {
      execFileSync("sh", ["-c", "echo partial; echo bad 1>&2; exit 5"], {
        cwd: base,
        encoding: "utf8",
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      message: "Command failed: sh",
      status: 5,
      stdout: "partial\n",
      stderr: "bad\n",
    });
    expect(() => execFileSync("no-such-program")).toThrow(/spawn no-such-program ENOENT/);
  });

  it("runs a command line through execSync", () => {
    expect(execSync("echo a && echo b", { cwd: vfsDirectory(), encoding: "utf8" })).toBe("a\nb\n");
    expect(() => execSync("exit 1")).toThrow(/Command failed: \/bin\/sh/);
  });
});

describe("execFile and exec", () => {
  /** Calls the given form and resolves with the callback's arguments. */
  async function called(
    start: (done: (...results: readonly unknown[]) => void) => unknown,
  ): Promise<readonly unknown[]> {
    return new Promise((resolve) => {
      start((...results) => {
        resolve(results);
      });
    });
  }

  it("calls back with text output for each argument form", async () => {
    const base = vfsDirectory();
    const options: SpawnOptions = { cwd: base };
    expect(await called((done) => execFile("echo", ["a"], options, done))).toEqual([
      null,
      "a\n",
      "",
    ]);
    expect(await called((done) => execFile("echo", ["b"], done))).toEqual([null, "b\n", ""]);
    expect(await called((done) => execFile("pwd", done))).toHaveLength(3);
  });

  it("calls back with an error carrying the exit code for a failing program", async () => {
    const [error, stdout, stderr] = await called((done) =>
      execFile("sh", ["-c", "echo out; echo bad 1>&2; exit 2"], done),
    );
    expect(error).toMatchObject({ code: 2, message: "Command failed: sh\nbad\n" });
    expect([stdout, stderr]).toEqual(["out\n", "bad\n"]);
  });

  it("calls back with the spawn error for an unknown program", async () => {
    const [error] = await called((done) => execFile("no-such-program", [], done));
    expect(error).toMatchObject({ code: "ENOENT" });
  });

  it("returns the running child with its streams, and tolerates a missing callback", async () => {
    const child = execFile("true");
    expect(child).toBeInstanceOf(ChildProcess);
    expect(child.stdout).not.toBeNull();
    expect(child.stderr).not.toBeNull();
    await observe(child);
  });

  it("runs a command line through exec, with and without options", async () => {
    const base = vfsDirectory({ "x.txt": "file\n" });
    expect(await called((done) => exec("echo hi", done))).toEqual([null, "hi\n", ""]);
    expect(await called((done) => exec("cat x.txt", { cwd: base }, done))).toEqual([
      null,
      "file\n",
      "",
    ]);
    const [error] = await called((done) => exec("exit 3", done));
    expect(error).toMatchObject({ code: 3 });
  });

  /** What `util.promisify(start)(...args)` settles to. */
  async function promisified(start: object, ...args: readonly unknown[]): Promise<unknown> {
    const wrapped: unknown = Reflect.apply(promisify, undefined, [start]);
    if (typeof wrapped !== "function") throw new Error("promisify returned no function");
    const settled: unknown = await Reflect.apply(wrapped, undefined, args);

    return settled;
  }

  it("resolves both output channels when promisified, as Node's own custom form does", async () => {
    await expect(promisified(exec, "echo out; echo bad 1>&2")).resolves.toEqual({
      stdout: "out\n",
      stderr: "bad\n",
    });
    await expect(promisified(execFile, "echo", ["a"])).resolves.toEqual({
      stdout: "a\n",
      stderr: "",
    });
    await expect(promisified(exec, "echo out; exit 3")).rejects.toMatchObject({
      code: 3,
      stdout: "out\n",
      stderr: "",
    });
  });
});

describe("fork", () => {
  it("is not available", () => {
    expect(() => fork()).toThrow("child_process.fork is not available in the browser shim");
  });
});
