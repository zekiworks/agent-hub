import { copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const packageRoot = path.resolve(import.meta.dir, "..");
const uiDir = path.join(packageRoot, "ui");
const publicDir = path.join(packageRoot, "public");

mkdirSync(publicDir, { recursive: true });

// The conversations (index.html + app.js), passkey sign-in (auth.html + auth.js) the audio thread of voice calls,
// the workers of a shared screen and of what stands behind people, and the reader of Excel files and CSVs.
for (const name of ["app", "auth", "call-worklet", "screen-worker", "backdrop-worker", "fine-worker", "sheet"]) {
  const buildResult = await Bun.build({
    entrypoints: [path.join(uiDir, `${name}.ts`)],
    outdir: publicDir,
    naming: `${name}.js`,
    target: "browser",
    format: "esm",
    minify: false,
  });
  if (!buildResult.success) {
    for (const log of buildResult.logs) {
      console.error(log);
    }
    process.exit(1);
  }
}

for (const file of ["index.html", "auth.html", "styles.css", "logo.svg", "logo-180.png", "logo-64.png", "logo-64-unread.png", "sw.js", "manifest.webmanifest", "person.bin", "person-fine.bin", "cabin.jpg", "ivy.jpg", "city.jpg", "candles.jpg", "mars.jpg", "books.jpg", "whiteboard.jpg"]) {
  copyFileSync(path.join(uiDir, file), path.join(publicDir, file));
}

console.log(`Built @agent-bus/server Web UI -> ${publicDir}`);
