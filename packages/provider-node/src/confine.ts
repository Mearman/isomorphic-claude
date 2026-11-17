/**
 * Keeps file operations inside a root. A path is allowed when, once the part that exists has every symlink resolved, it is the root or below it; a symlink that leads out of the root is therefore as forbidden as a path that names the outside directly.
 */
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { providerError } from "providers-contract/errors.ts";

/** The real path of `target` with its longest existing ancestor resolved, and the rest of the segments kept as written. */
function resolvedWhereItExists(target: string): string {
  let existing = path.resolve(target);
  const missing: string[] = [];
  while (!existsSync(existing) && path.dirname(existing) !== existing) {
    missing.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }

  return path.join(realpathSync(existing), ...missing);
}

/** What decides whether a path is inside the root. */
export interface Confinement {
  /** The root, with its own symlinks resolved. */
  readonly root: string;
  /** Throws `EACCES` unless `target` is the root or below it. */
  check: (target: string, syscall: string) => void;
}

/** A confinement to `root`, which must exist. */
export function confineTo(root: string): Confinement {
  const real = realpathSync(root);

  return {
    root: real,
    check: (target, syscall) => {
      const resolved = resolvedWhereItExists(target);
      const relative = path.relative(real, resolved);
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw providerError("EACCES", syscall, { path: target });
      }
    },
  };
}
