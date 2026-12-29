import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { build } from "vite";
import { checkPackage } from "@graftweb/pack";
import { checkPath } from "@graftweb/pack/node";
import { validateManifest } from "@graftweb/protocol/manifest";
import react from "@vitejs/plugin-react";
import vue from "@vitejs/plugin-vue";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import graft, { graftRuntime } from "../../vite-plugin/src/index.js";
import { main } from "../src/cli.js";
import { ROOTSTOCK_VERSION, VERSION, appIdFor, scaffold } from "../src/index.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
const temp = async (parent = tmpdir()) => {
  const d = await mkdtemp(join(parent, "graft-create-"));
  dirs.push(d);
  return d;
};

describe("@graftweb/create", () => {
  test("the vanilla template is a valid package as created", async () => {
    const dir = join(await temp(), "my-notes");
    const r = await scaffold({ dir, template: "vanilla", id: "com.acme.notes" });
    expect(r.files).toEqual([".gitignore", "README.md", "app/graft.json", "app/index.html", "package.json"]);
    const check = await checkPath(join(dir, "app"));
    expect(check.ok && check.index.appId).toBe("com.acme.notes");
    expect(await readFile(join(dir, "README.md"), "utf8")).toContain("com.acme.notes");
  });

  test("the vite-ts template builds into a valid .graft", async () => {
    // Inside the repository, so that @graftweb/app resolves to the workspace package.
    const parent = await temp(fileURLToPath(new URL(".", import.meta.url)));
    const dir = join(parent, "orders-app");
    const r = await scaffold({ dir });
    expect(r.id).toBe("app.orders-app");
    expect(r.files).toEqual(expect.arrayContaining(["graft.dev.ts", "index.html", "public/graft.json", "src/main.ts", "vite.config.ts", ".gitignore"]));
    const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
    expect(pkg.name).toBe("orders-app");
    expect(pkg.dependencies["@graftweb/app"]).toBe("^" + VERSION);
    await build({ root: dir, configFile: false, logLevel: "silent", build: { target: "es2022" }, plugins: [graft()] });
    const built = await checkPackage(new Uint8Array(await readFile(join(dir, "app.orders-app-0.1.0.graft"))));
    expect(built.ok).toBe(true);
    if (built.ok) expect(Object.keys(built.index.files).some((p) => p.startsWith("/assets/") && p.endsWith(".js"))).toBe(true);
  }, 60_000);

  test.each([
    ["react", react, "src/App.tsx"],
    ["vue", vue, "src/App.vue"],
    ["svelte", svelte, "src/App.svelte"],
  ] as const)("the %s template builds into a valid .graft", async (template, plugin, app) => {
    const parent = await temp(fileURLToPath(new URL(".", import.meta.url)));
    const dir = join(parent, template + "-app");
    const r = await scaffold({ dir, template });
    expect(r.files).toEqual(expect.arrayContaining(["graft.dev.ts", "index.html", "public/graft.json", "vite.config.ts", ".gitignore", app]));
    const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
    expect(pkg.dependencies["@graftweb/" + template]).toBe("^" + VERSION);
    await build({ root: dir, configFile: false, logLevel: "silent", build: { target: "es2022" }, plugins: [plugin(), graft()] });
    const built = await checkPackage(new Uint8Array(await readFile(join(dir, `app.${template}-app-0.1.0.graft`))));
    expect(built.ok).toBe(true);
  }, 60_000);

  test("the react-router template: a bindable app with React Router, Vite 8 and Tailwind", async () => {
    // Not built here: React Router 8 needs React 19.2 and Vite 8, newer than this repository's own.
    const dir = join(await temp(), "routes-app");
    const r = await scaffold({ dir, template: "react-router", id: "com.acme.routes" });
    expect(r.files).toEqual(
      expect.arrayContaining([".gitignore", "README.md", "graft.dev.ts", "index.html", "public/graft.json", "src/main.tsx", "src/Layout.tsx", "src/index.css", "src/routes/Item.tsx", "vite.config.ts"]),
    );
    const manifest = JSON.parse(await readFile(join(dir, "public", "graft.json"), "utf8"));
    expect(validateManifest(manifest).ok).toBe(true);
    expect([manifest.id, manifest.routing, manifest.routes]).toEqual(["com.acme.routes", { bindable: true }, { mode: "spa" }]);
    const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
    expect(pkg.dependencies).toMatchObject({ "@graftweb/app": "^" + VERSION, "@graftweb/react": "^" + VERSION, "react-router": "^8.5.5" });
    expect(pkg.devDependencies).toMatchObject({ vite: "^8.0.0", "@vitejs/plugin-react": "^6.0.0", tailwindcss: "^4.3.0", "@tailwindcss/vite": "^4.3.0" });
    expect(await readFile(join(dir, "src", "main.tsx"), "utf8")).toContain("createBrowserRouter");
    expect(await readFile(join(dir, "src", "index.css"), "utf8")).toContain('@import "tailwindcss"');
    expect(await readFile(join(dir, "vite.config.ts"), "utf8")).toMatch(/plugins: \[react\(\), tailwindcss\(\), graft\(\)\]/);
    for (const f of r.files) expect(await readFile(join(dir, f), "utf8")).not.toMatch(/\{\{\w+\}\}/);
  });

  test("the host template builds, and its app is a valid package", async () => {
    const parent = await temp(fileURLToPath(new URL(".", import.meta.url)));
    const dir = join(parent, "my-host");
    const r = await scaffold({ dir, template: "host" });
    expect(r.files).toEqual(expect.arrayContaining(["app/graft.json", "app/index.html", "index.html", "src/main.ts", "vite.config.ts"]));
    const check = await checkPath(join(dir, "app"));
    expect(check.ok && check.index.appId).toBe("app.my-host.hello");
    await build({ root: dir, configFile: false, logLevel: "silent", build: { target: "es2022" }, plugins: [graftRuntime()] });
    const html = await readFile(join(dir, "dist", "index.html"), "utf8");
    expect(html).toMatch(/<script type="module"[^>]+src="\/assets\/index-[^"]+\.js"/);
  }, 60_000);

  test("the fullstack template: a front end and a backend with one id", async () => {
    const dir = join(await temp(), "notes");
    const r = await scaffold({ dir, template: "fullstack", id: "com.acme.notes" });
    expect(r.files).toEqual(
      expect.arrayContaining(["graft.dev.ts", "public/graft.json", "src/main.ts", "vite.config.ts", "server/rootstock.json", "server/src/worker.ts", "server/rootstock-env.d.ts", "server/migrations/0001_init.sql", "server/test/worker.test.ts", "server/tsconfig.json", ".gitignore"]),
    );
    const front = JSON.parse(await readFile(join(dir, "public", "graft.json"), "utf8"));
    const back = JSON.parse(await readFile(join(dir, "server", "rootstock.json"), "utf8"));
    expect([front.id, front.version]).toEqual([back.id, back.version]);
    expect(front.uses.methods).toContain("rootstock.fetch");
    expect(validateManifest(front).ok).toBe(true);
    const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
    expect(pkg.dependencies["@graftweb/app"]).toBe("^" + VERSION);
    expect(pkg.dependencies["@graftweb/rootstock-graft"]).toBe("^" + ROOTSTOCK_VERSION);
    expect(pkg.devDependencies["@graftweb/rootstock-cli"]).toBe("^" + ROOTSTOCK_VERSION);
    expect(pkg.scripts.typecheck).toBe("tsc && tsc -p server");
    expect(await readFile(join(dir, "server", "rootstock-env.d.ts"), "utf8")).toContain("com.acme.notes's worker");
    expect(JSON.stringify(Object.values(pkg))).not.toMatch(/\{\{/);
  });

  test("refuses a non-empty directory, a bad id and an unknown template", async () => {
    const dir = await temp();
    await scaffold({ dir: join(dir, "a"), template: "vanilla" });
    await expect(scaffold({ dir: join(dir, "a") })).rejects.toThrow(/not empty/);
    await expect(scaffold({ dir: join(dir, "b"), id: "Bad Id" })).rejects.toThrow(/appId/);
    await expect(scaffold({ dir: join(dir, "c"), template: "nope" as "vanilla" })).rejects.toThrow(/unknown template/);
    expect(appIdFor("My App!")).toBe("app.my-app");
  });

  test("the command", async () => {
    const dir = await temp();
    const out: string[] = [];
    expect(await main([join(dir, "x"), "--template", "vanilla", "--id", "com.acme.x"], (s) => out.push(s))).toBe(0);
    expect(out.join("\n")).toContain("Created com.acme.x");
    expect(await main([], (s) => out.push(s))).toBe(2);
    expect(await main([join(dir, "x")], (s) => out.push(s))).toBe(1);
  });
});
