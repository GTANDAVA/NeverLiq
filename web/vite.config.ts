import { defineConfig, type Plugin } from "vite";
import { readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { resolve } from "node:path";

// Testnet addresses written by scripts/deploy-testnet.sh.
const env = Object.fromEntries(
  readFileSync(resolve(__dirname, "../deployments/testnet.env"), "utf8")
    .split(/\r?\n/)
    .filter((l) => /^[A-Z_0-9]+=/.test(l))
    .map((l) => l.split("=") as [string, string]),
);

/**
 * Demo control, dev server only (never in the built site): applies the public
 * demo shock on the price adapter with the admin's local stellar CLI identity.
 * POST /api/shock?asset=XLM&bps=2400
 */
function demoShock(): Plugin {
  return {
    name: "neverliq-demo-shock",
    configureServer(server) {
      server.middlewares.use("/api/shock", (req, res) => {
        const url = new URL(req.url ?? "", "http://localhost");
        const asset = url.searchParams.get("asset") === "CETES" ? env.CETES : env.XLM;
        const bps = String(Math.max(0, Math.min(9000, Number(url.searchParams.get("bps") ?? 0))));
        if (req.method !== "POST") {
          res.statusCode = 405;
          return res.end();
        }
        execFile(
          "stellar",
          ["contract", "invoke", "--id", env.ORACLE_ID, "--source-account", process.env.NL_ADMIN ?? "greg",
            "--network", "testnet", "--send", "yes", "--", "set_shock", "--asset", asset, "--bps", bps],
          (err, _out, stderr) => {
            res.setHeader("content-type", "application/json");
            res.statusCode = err ? 500 : 200;
            res.end(JSON.stringify(err ? { ok: false, error: stderr.slice(-300) } : { ok: true, bps }));
          },
        );
      });
    },
  };
}

export default defineConfig({
  define: { __NL__: JSON.stringify(env) },
  plugins: [demoShock()],
  build: { target: "es2022" },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
});
