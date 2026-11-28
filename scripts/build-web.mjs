import { build } from "esbuild";
import { createHash } from "node:crypto";
import { readFile, writeFile, readdir, unlink } from "node:fs/promises";

const checkOnly = process.argv.includes("--check");

// Build Belarusian locale as a separate content-hashed chunk so default Russian
// users on Edge/2G never download ~236 KB of unused translations at startup.
const beResult = await build({
  entryPoints: ["web/js/locales/be.js"],
  bundle: true,
  write: false,
  format: "esm",
  minify: true,
  charset: "utf8",
  target: ["safari16", "chrome110", "firefox115"],
  legalComments: "none"
});
const beBytes = beResult.outputFiles[0].contents;
const beHash = createHash("sha256").update(beBytes).digest("hex").slice(0, 12);
const beFile = `be.${beHash}.js`;

const lazyBeLocalePlugin = {
  name: "bulbam-lazy-be-locale",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^\.\/locales\/be\.js$/ }, () => ({
      path: "virtual:bulbam-lazy-be",
      namespace: "bulbam-lazy-be"
    }));
    pluginBuild.onLoad({ filter: /.*/, namespace: "bulbam-lazy-be" }, () => ({
      contents: `
        export const be = {};
        let loaded = false;
        let pending = null;
        export function isBelarusianLoaded() { return loaded; }
        export function loadBelarusianLocale() {
          if (loaded) return Promise.resolve(be);
          if (!pending) {
            pending = import("/${beFile}").then((mod) => {
              Object.assign(be, mod.be || {});
              loaded = true;
              return be;
            }).catch((error) => {
              pending = null;
              throw error;
            });
          }
          return pending;
        }
      `,
      loader: "js"
    }));
  }
};

const result = await build({
  entryPoints: ["web/boot.js"],
  bundle: true,
  write: false,
  format: "esm",
  minify: true,
  charset: "utf8",
  target: ["safari16", "chrome110", "firefox115"],
  legalComments: "none",
  plugins: [lazyBeLocalePlugin]
});
const bytes = result.outputFiles[0].contents;
const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
const file = `boot.${hash}.js`;
const indexPath = "web/index.html";
const index = await readFile(indexPath, "utf8");
// CSS URLs are content-versioned just like the JS bundle. The service worker
// serves cached styles before background refresh, so unversioned URLs could
// keep shipping obsolete iPhone/VoiceOver layouts after a successful deploy.
let revised = index.replace(/\/boot\.(?:bundle|[a-f0-9]{12})\.js/g, `/${file}`);
if (revised === index && !index.includes(`/${file}`)) {
  revised = index.replace(/\/boot\.js(?!\?fallback=1)/g, `/${file}`);
}
if (revised === index && !index.includes(`/${file}`)) throw Error("Boot import not found in HTML");
for (const stylesheet of ["styles.css", "canonical-ui.css"]) {
  const cssHash = createHash("sha256")
    .update(await readFile(`web/${stylesheet}`))
    .digest("hex").slice(0, 12);
  const pattern = stylesheet === "styles.css"
    ? /href="\/styles\.css(?:\?v=[a-f0-9]{12})?"/g
    : /href="\/canonical-ui\.css(?:\?v=[a-f0-9]{12})?"/g;
  const before = revised;
  revised = revised.replace(pattern, `href="/${stylesheet}?v=${cssHash}"`);
  if (before === revised && !revised.includes(`/${stylesheet}?v=${cssHash}`))
    throw Error(`Stylesheet reference not found for ${stylesheet}`);
}
const webFiles = await readdir("web");
const oldBundles = webFiles.filter((name) => /^boot\.[a-f0-9]{12}\.js$/.test(name));
const oldBeBundles = webFiles.filter((name) => /^be\.[a-f0-9]{12}\.js$/.test(name));
const swPath = "web/sw.js";
const swOriginal = await readFile(swPath, "utf8");
const shellDigest = createHash("sha256").update(bytes)
  .update(beBytes)
  .update(await readFile("web/styles.css"))
  .update(await readFile("web/canonical-ui.css"))
  .digest("hex").slice(0, 12);
const swRevised = swOriginal.replace(/const SHELL_CACHE = "bulbam-shell-[^"]+";/,
  `const SHELL_CACHE = "bulbam-shell-${shellDigest}";`);
if (checkOnly) {
  if (revised !== index || swRevised !== swOriginal ||
      oldBundles.length !== 1 || oldBundles[0] !== file ||
      oldBeBundles.length !== 1 || oldBeBundles[0] !== beFile ||
      !Buffer.from(await readFile(`web/${file}`)).equals(Buffer.from(bytes)) ||
      !Buffer.from(await readFile(`web/${beFile}`)).equals(Buffer.from(beBytes))) {
    throw Error("Boot bundle is out of sync. Run npm run build:web and commit the generated HTML/bundle.");
  }
} else {
  for (const name of oldBundles) if (name !== file) await unlink(`web/${name}`);
  for (const name of oldBeBundles) if (name !== beFile) await unlink(`web/${name}`);
  await writeFile(`web/${file}`, bytes);
  await writeFile(`web/${beFile}`, beBytes);
  if (revised !== index) await writeFile(indexPath, revised);
  if (swRevised !== swOriginal) await writeFile(swPath, swRevised);
}
console.log(`Boot bundle: ${file}, ${bytes.length} bytes (+ lazy ${beFile}, ${beBytes.length} bytes)${checkOnly ? " (verified)" : ""}`);
