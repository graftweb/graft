/** Node helpers: read a directory into a file map, pack it, check a directory or a .graft file. */
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { checkPackage, packFiles, type CheckResult, type FileMap, type PackOptions, type PackResult } from "./pack.js";

export interface ReadDirectoryOptions {
  /** Skip these names at any depth (default: dot files, node_modules, *.graft). */
  ignore?: (name: string, path: string) => boolean;
}

const defaultIgnore = (name: string) => name.startsWith(".") || name === "node_modules" || name.endsWith(".graft");

/** Every file under dir, keyed by its path relative to dir ("/" separated). */
export async function readDirectory(dir: string, options: ReadDirectoryOptions = {}): Promise<FileMap> {
  const ignore = options.ignore ?? defaultIgnore;
  const out: FileMap = {};
  const walk = async (d: string): Promise<void> => {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const p = join(d, entry.name);
      const rel = relative(dir, p).split(sep).join("/");
      if (ignore(entry.name, rel)) continue;
      if (entry.isDirectory()) await walk(p);
      else if (entry.isFile()) out[rel] = new Uint8Array(await readFile(p));
    }
  };
  await walk(dir);
  return out;
}

export async function packDirectory(dir: string, options: PackOptions & ReadDirectoryOptions = {}): Promise<PackResult> {
  return packFiles(await readDirectory(dir, options), options);
}

/** Check a directory or a .graft file. */
export async function checkPath(path: string): Promise<CheckResult> {
  if ((await stat(path)).isDirectory()) return checkPackage({ files: await readDirectory(path) });
  return checkPackage(new Uint8Array(await readFile(path)));
}
