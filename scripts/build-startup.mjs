import { build } from "esbuild";

const result = await build({
  entryPoints: ["startup-support.ts"],
  outfile: "startup.bundle.js",
  bundle: true,
  define: { MCP_REGISTRATION_ONLY: "true" },
  platform: "node",
  target: "node20",
  format: "esm",
  minify: true,
  metafile: true,
  plugins: [{
    name: "registration-only",
    setup(builder) {
      builder.onResolve({ filter: /.*/ }, ({ path, kind }) => {
        if (kind === "dynamic-import") return { path, external: true };
        if (path === "typebox/value" || path === "@earendil-works/pi-tui") {
          return { path, external: true, sideEffects: false };
        }
      });
    },
  }],
});

for (const output of Object.values(result.metafile.outputs)) {
  for (const item of output.imports) {
    if (!item.path.startsWith("node:")) {
      throw new Error(`Unexpected startup dependency: ${item.path}`);
    }
  }
}
