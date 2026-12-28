import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const pubDir = path.join(root, "public");

for (const entry of fs.readdirSync(pubDir)) {
  if (entry.endsWith(".js") || entry.endsWith(".map")) {
    fs.rmSync(path.join(pubDir, entry), { force: true });
  }
}

const result = await Bun.build({
  entrypoints: [path.join(root, "ui/chatgpt.tsx")],
  outdir: pubDir,
  target: "browser",
  format: "esm",
  minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [
    {
      name: "drop-unused-highlights",
      setup(build) {
        build.onResolve({ filter: /^@pierre\/highlights$/ }, () => ({
          path: "@pierre/highlights",
          namespace: "noop",
        }));
        build.onLoad({ filter: /.*/, namespace: "noop" }, () => ({
          contents: "export const isSupportedLanguage = () => false; export const codeToTokens = async () => ({ tokens: [] });",
          loader: "js",
        }));
      },
    },
  ],
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
for (const out of result.outputs) {
  console.log("built:", path.basename(out.path), out.size, "bytes");
}
