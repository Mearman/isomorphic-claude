import { writeFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import fs from "./fs.ts";
import {
  realBash,
  realDirectory,
  removeRealDirectories,
  shell,
  vfsDirectory,
} from "./child_process/test-support.ts";

afterAll(removeRealDirectories);

describe("the shell against the real bash", () => {
  const scripts: [string, string][] = [
    ["double-quoted parameters", 'X=5; echo "x=$X" "${X}y" "${U:-def}" "$?"'],
    ["the status in quotes", 'false; echo "exit=$?"'],
    ["pipelines", "printf 'c\\nb\\na\\n' | sort | head -n 2"],
    ["a pipeline of three", "echo hello world | tr a-z A-Z | cut -d ' ' -f 2"],
    [
      "if, elif and else",
      "x=2; if [ $x -eq 1 ]; then echo one; elif [ $x -eq 2 ]; then echo two; else echo other; fi",
    ],
    ["a for loop over words", 'for w in a b c; do echo "item $w"; done'],
    ["a C-style for loop", "for (( i = 0; i < 3; i++ )); do echo $i; done"],
    ["a while loop with arithmetic", "n=3; while (( n > 0 )); do echo $n; n=$(( n - 1 )); done"],
    [
      "until, break and continue",
      "i=0; until [ $i -ge 5 ]; do i=$((i+1)); [ $i -eq 2 ] && continue; [ $i -eq 4 ] && break; echo $i; done",
    ],
    [
      "a case statement",
      "for f in apple banana cherry; do case $f in a*) echo A;; b*|c*) echo BC;; esac; done",
    ],
    [
      "functions with arguments and return",
      'f() { echo "got $1 and $2"; return 3; }; f x y; echo $?',
    ],
    ["local variables", "x=outer; f() { local x=inner; echo $x; }; f; echo $x"],
    [
      "indexed arrays",
      'a=(one two three); echo ${#a[@]} ${a[1]} "${a[@]}"; a[5]=six; echo ${#a[@]} ${a[5]}',
    ],
    ["array append and keys", 'a=(x); a+=(y z); echo "${a[@]}" "${!a[@]}"'],
    ["associative arrays", "declare -A m; m[k]=v; m[j]=w; echo ${m[k]} ${#m[@]}"],
    [
      "parameter expansion operators",
      "v=hello_world; echo ${v#hello} ${v%world} ${v/o/0} ${v//o/0} ${v^^} ${#v} ${v:2:3}",
    ],
    [
      "default and alternative values",
      'unset u; v=set; echo "${u-a}" "${u:-b}" "${v:+yes}" "${u:+no}" "${u:=assigned}" "$u"',
    ],
    [
      "arithmetic",
      "echo $(( 7 * 6 )) $(( 10 / 3 )) $(( 10 % 3 )) $(( 2 ** 8 )) $(( (1 + 2) * 3 )) $(( 5 > 3 ? 1 : 0 ))",
    ],
    [
      "conditional expressions",
      '[[ abc == a* ]] && echo glob; [[ abc =~ ^a.c$ ]] && echo re; [[ -z "" && ! -n "" ]] && echo empty; [[ 3 -lt 10 ]] && echo lt',
    ],
    ["a here-document", "cat <<EOF\nline $((1+1))\nsecond\nEOF"],
    ["a quoted here-document", "cat <<'EOF'\nno $expansion here\nEOF"],
    ["a here-string", "cat <<< 'from here-string'"],
    ["brace expansion", "echo {a,b,c} {1..4} pre{x,y}post"],
    ["command substitution and nesting", 'echo "$(echo a $(echo b))"; echo `echo back`'],
    ["subshell scope", "x=1; (x=2; echo $x); echo $x"],
    ["a group", "{ echo a; echo b; } | wc -l | tr -d ' '"],
    ["read from a here-string", "read -r a b <<< 'one two three'; echo $a $b"],
    [
      "read in a while loop",
      "printf 'l1\\nl2\\n' | while read -r line; do echo \"got $line\"; done",
    ],
    ["redirect and read back", "echo hi > f.txt && cat f.txt && echo again >> f.txt && cat f.txt"],
    ["stderr to stdout", "{ echo out; echo err >&2; } 2>&1"],
    ["set -e stops at a failure", "set -e; echo before; false; echo after"],
    [
      "set -e spares a condition",
      "set -e; if false; then echo no; fi; false || echo handled; echo end",
    ],
    ["pipefail", "set -o pipefail; false | true; echo $?"],
    [
      "positional parameters",
      'set -- a b c; echo $# $1 $3; shift; echo $@ $#; for x in "$@"; do echo "<$x>"; done',
    ],
    ["printf formats", "printf '%s|%5s|%-5s|%05d|%x|%.2f|%c\\n' a b c 42 255 3.14159 xyz"],
    ["printf reuses its format", "printf '%s-' a b c; echo"],
    ["echo escapes", 'echo -e "a\\tb\\nc"; echo -n no-newline; echo'],
    [
      "test builtin operators",
      "[ -n x ] && [ 1 -lt 2 ] && [ a != b ] && [ ! -e nothing ] && echo ok",
    ],
    ["eval", 'cmd="echo evaluated"; eval $cmd'],
    ["export and env", "export A=1; env | grep '^A=' ; A=2 env | grep '^A='"],
    ["unset", 'x=1; unset x; echo "[$x]"'],
    ["wc and seq", "seq 1 5 | wc -l | tr -d ' '; seq 2 2 8 | tr '\\n' ' '; echo"],
    [
      "a function that recurses",
      "fact() { if [ $1 -le 1 ]; then echo 1; else echo $(( $1 * $(fact $(( $1 - 1 ))) )); fi; }; fact 5",
    ],
    ["globbing", "touch a.txt b.txt c.log; echo *.txt; echo ?.log; echo [ab].txt; echo *.none"],
    ["quoting prevents globbing", "touch a.txt; echo '*.txt' \"*.txt\" \\*.txt"],
    [
      "a script run as a command",
      "printf 'echo from $0 with $1\\n' > s.sh; bash s.sh arg; chmod +x s.sh; ./s.sh arg2",
    ],
    ["nested quotes in substitution", 'echo "$(echo "a b")" c'],
    ["IFS splitting", 'x="a:b:c"; IFS=:; set -- $x; echo $# $2'],
    ["line continuation", "echo one \\\ntwo"],
    ["the last status of a list", "true && false; echo $?; false || true; echo $?"],
    ["negation", "! false; echo $?; ! true; echo $?"],
    [
      "wc selects counts by flag",
      "printf 'alpha line\\nsecond line\\n' > a.txt; wc -l < a.txt | tr -d ' '; wc -w < a.txt | tr -d ' '; wc -c < a.txt | tr -d ' '; wc -m < a.txt | tr -d ' '",
    ],
    [
      "wc with a file name and a total",
      "printf 'a b\\n' > a.txt; wc -w a.txt | sed 's/^ *//'; wc -l a.txt a.txt | sed 's/^ *//'",
    ],
    [
      "sed addresses and substitution",
      "printf 'one\\ntwo\\nthree\\n' > f.txt; sed -n '2p' f.txt; sed '1d' f.txt; sed -n '2,3p' f.txt; sed -n '$p' f.txt; sed -n '/tw/p' f.txt; sed 's/o/0/g' f.txt; sed -E 's/(t)(w)/\\2\\1/' f.txt; sed -n 's/e/E/p' f.txt; sed '2q' f.txt",
    ],
    ["sed on standard input", "echo 'a.b.c' | sed 's/\\./-/g'"],
    [
      "awk fields and sums",
      "printf 'alpha 1\\nbeta 2\\ngamma 3\\n' > d.txt; awk '{print $2}' d.txt; awk '{s+=$2} END{print s, NR}' d.txt; awk 'NR==2' d.txt; awk '/a$/ {print NR\": \"$1}' d.txt",
    ],
    [
      "awk field separator and variables",
      "echo a:b:c | awk -F: '{print $2, NF}'; awk -v n=3 'BEGIN{for(i=1;i<=n;i++) s=s i; print s}'",
    ],
    [
      "awk printf and arrays",
      "awk 'BEGIN{printf \"%d %s %.2f\\n\", 3, \"x\", 2.5}'; printf 'a 1\\nb 2\\n' | awk '{a[$1]=$2} END{n=0; for(k in a) n+=a[k]; print n}'",
    ],
    [
      "awk functions, conditions and assignment to fields",
      "printf 'alpha 1\\nbeta 2\\n' > d.txt; awk 'function f(x){return x*2} {print f($2)}' d.txt; awk '$2>1 && $1!~/ga/' d.txt; awk '{ $2=$2*10; print }' d.txt",
    ],
    [
      "awk string functions",
      'awk \'BEGIN{n=split("a,b,c",p,","); print n, p[2]; print substr("hello",2,3), toupper("x"), index("abc","c"), length("abc")}\'; echo aaa | awk \'{gsub(/a/,"A"); print}\'',
    ],
    [
      "awk loops and ranges",
      "awk 'BEGIN{x=5; while(x>2){x--; if(x==3) continue; printf \"%d \", x}; print \"\"}'; printf '1\\n2\\n3\\n' | awk 'NR==1,NR==2{print NR}'",
    ],
    [
      "awk arithmetic and comparison",
      "echo '1 2 3' | awk '{print NF, $NF; print 7/2, 10%3, 2^3, 1e3; print (1==1) (\"a\"<\"b\")}'",
    ],
    ["BASH_VERSION is set", '[ -n "$BASH_VERSION" ] && echo set'],
  ];

  for (const [name, script] of scripts) {
    it(`gives the same status and output as bash for: ${name}`, () => {
      const shim = shell(script, vfsDirectory());
      const real = realBash(script, realDirectory());
      expect({ status: shim.status, stdout: shim.stdout }).toEqual({
        status: real.status,
        stdout: real.stdout,
      });
    });
  }

  it("runs a script that computes primes with a sieve, as a model writes one", () => {
    const script = [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      'limit="${1:-100}"',
      'if ! [[ "$limit" =~ ^[0-9]+$ ]] || (( limit < 2 )); then',
      '    echo "Usage: $0 [limit]" >&2',
      "    exit 1",
      "fi",
      "is_prime=()",
      "for (( n = 0; n <= limit; n++ )); do is_prime[n]=1; done",
      "is_prime[0]=0; is_prime[1]=0",
      "for (( i = 2; i * i <= limit; i++ )); do",
      "    if (( is_prime[i] )); then",
      "        for (( j = i * i; j <= limit; j += i )); do is_prime[j]=0; done",
      "    fi",
      "done",
      "count=0",
      "for (( n = 2; n <= limit; n++ )); do",
      "    if (( is_prime[n] )); then count=$(( count + 1 )); printf '%s ' \"$n\"; fi",
      "done",
      "echo",
      'echo "Found $count primes up to $limit."',
      "",
    ].join("\n");
    const base = vfsDirectory({ "primes.sh": script });
    const realBase = realDirectory();
    fs.writeFileSync(`${base}/primes.sh`, script);
    writeFileSync(`${realBase}/primes.sh`, script);
    for (const command of [
      "bash primes.sh",
      "bash primes.sh 100",
      "chmod +x primes.sh && ./primes.sh 30",
      "bash primes.sh abc",
    ]) {
      const shim = shell(command, base);
      const real = realBash(command, realBase);
      expect({ status: shim.status, stdout: shim.stdout, stderr: shim.stderr }).toEqual({
        status: real.status,
        stdout: real.stdout,
        stderr: real.stderr,
      });
    }
  });

  it("reports an unknown command and a missing script the way bash does", () => {
    const base = vfsDirectory();
    expect(shell("nothing-here; echo $?", base).stdout).toBe("127\n");
    expect(shell("bash missing.sh", base).status).toBe(127);
    expect(shell("./missing.sh", base).stderr).toContain("No such file or directory");
  });

  it("reports a nounset failure and stops", () => {
    const result = shell(
      "set -u; echo before; echo $undefined_variable; echo after",
      vfsDirectory(),
    );
    expect(result.stdout).toBe("before\n");
    expect(result.stderr).toContain("unbound variable");
    expect(result.status).toBe(1);
  });

  it("stops a runaway recursion instead of overflowing the stack", () => {
    const result = shell("f() { f; }; f; echo done", vfsDirectory());
    expect(result.stderr).toContain("maximum function nesting level");
  });
});
