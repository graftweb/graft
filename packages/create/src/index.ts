/** Scaffold a Graft app from a template (docs/design/04 §SDK.7.1). */
import { cp, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const VERSION = "0.0.0";
/** The Rootstock packages the fullstack template depends on. */
export const ROOTSTOCK_VERSION = "0.6.0";
export const TEMPLATES = ["vite-ts", "react", "react-router", "vue", "svelte", "vanilla", "host", "fullstack"] as const;
export type Template = (typeof TEMPLATES)[number];

export interface ScaffoldOptions {
  /** The directory to create (must be empty or absent). */
  dir: string;
  template?: Template;
  /** The appId; default derived from the directory name. */
  id?: string;
  /** Shown to users; default the directory name. */
  name?: string;
}

const APP_ID = /^[a-z0-9](?:[a-z0-9.-]{1,126})[a-z0-9]$/;

export function appIdFor(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9.-]+/g, "-").replace(/-{2,}/g, "-").replace(/^[.-]+|[.-]+$/g, "");
  return `app.${slug || "unnamed"}`;
}

const templatesDir = () => join(dirname(fileURLToPath(import.meta.url)), "..", "templates");

/** Files named this way are renamed on copy (npm drops dot files from packages). */
const RENAMES: Record<string, string> = { gitignore: ".gitignore" };

async function* files(dir: string): AsyncGenerator<string> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* files(p);
    else yield p;
  }
}

export async function scaffold(options: ScaffoldOptions): Promise<{ dir: string; template: Template; id: string; files: string[] }> {
  const template = options.template ?? "vite-ts";
  if (!TEMPLATES.includes(template)) throw new Error(`unknown template "${template}" (one of: ${TEMPLATES.join(", ")})`);
  const dir = resolve(options.dir);
  const name = options.name ?? basename(dir);
  const id = options.id ?? appIdFor(name);
  if (!APP_ID.test(id) || id.includes("--")) throw new Error(`"${id}" is not a valid appId: lowercase letters, digits, "." and "-", 3–128 characters, no "--"`);
  const existing = await stat(dir).then((s) => (s.isDirectory() ? readdir(dir) : Promise.reject(new Error(`${dir} is a file`))), () => [] as string[]);
  if (existing.length) throw new Error(`${dir} is not empty`);
  await mkdir(dir, { recursive: true });
  const from = join(templatesDir(), template);
  await cp(from, dir, { recursive: true });
  const vars: Record<string, string> = { name, id, title: name, graftVersion: VERSION, rootstockVersion: ROOTSTOCK_VERSION };
  const written: string[] = [];
  for await (const file of files(dir)) {
    const text = await readFile(file, "utf8");
    await writeFile(file, text.replace(/\{\{(\w+)\}\}/g, (m, k: string) => vars[k] ?? m));
    const renamed = RENAMES[basename(file)];
    const final = renamed ? join(dirname(file), renamed) : file;
    if (renamed) await rename(file, final);
    written.push(final.slice(dir.length + 1).split("\\").join("/"));
  }
  return { dir, template, id, files: written.sort() };
}
