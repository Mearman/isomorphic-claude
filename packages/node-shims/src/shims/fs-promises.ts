/**
 * Node's `fs/promises`: the promise forms of the in-memory file system, which `fs.promises` also exposes.
 */
import { promises } from "./fs.ts";

export const {
  stat,
  lstat,
  access,
  mkdir,
  rmdir,
  unlink,
  rm,
  readdir,
  readFile,
  writeFile,
  appendFile,
  rename,
  copyFile,
  utimes,
  lutimes,
  link,
  statfs,
  opendir,
  cp,
  chmod,
  chown,
  symlink,
  readlink,
  mkdtemp,
  open,
  realpath,
} = promises;

const fsPromises = promises;

export default fsPromises;
