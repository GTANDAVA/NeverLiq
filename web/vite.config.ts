import { defineConfig, type Plugin } from "vite";
import { readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { resolve } from "node:path";

// Testnet addresses written by scripts/deploy-testnet.sh.
const envFile = resolve(__dirname, "../deployments/testnet.env");
const env = Object.fromEntries(
  readFileSync(envFile, "utf8")
    .split(/\r?\n/)
    .filter((l) => /^[A-Z_0-9]+=/.test(l))
    .map((l) => l.split("=") as [string, string]),
);

/**
 * Demo control, dev server only (never in the built site): applies the public
 * demo shock on the price adapter with the admin's local stellar CLI identity.
 * POST /api/shock?asset=XLM|CETES|XLM_C&bps=2400
 * Also the demo xBTC rescuer for pool C (POST /api/rescue-xbtc?shield=…).
 */
const admin = process.env.NL_ADMIN ?? "greg";
const lender = process.env.NL_LENDER ?? "arbitre";

/** `stellar contract invoke … --network testnet`, resolves with the last output line. */
function cli(args: string[]): Promise<string> {
  return new Promise((ok, fail) =>
    execFile("stellar", ["contract", "invoke", "--network", "testnet", ...args], (err, out, stderr) =>
      err ? fail(stderr.slice(-300)) : ok(out.trim().split(/\r?\n/).pop() ?? ""),
    ),
  );
}

function reply(res: import("node:http").ServerResponse, body: unknown, status = 200) {
  res.setHeader("content-type", "application/json");
  res.statusCode = status;
  res.end(JSON.stringify(body));
}

function demoShock(): Plugin {
  return {
    name: "neverliq-demo-shock",
    configureServer(server) {
      // New addresses: reload them without restarting by hand.
      server.watcher.add(envFile);
      server.watcher.on("change", (file) => {
        if (resolve(file) === envFile) void server.restart();
      });
      server.middlewares.use("/api/shock", (req, res) => {
        const url = new URL(req.url ?? "", "http://localhost");
        const which = url.searchParams.get("asset");
        // XLM_C = XLM as pool C (EquitX) sees it: its own price adapter.
        const asset = which === "CETES" ? env.CETES : env.XLM;
        const oracle = which === "XLM_C" ? env.ORACLE_C : env.ORACLE_ID;
        const bps = String(Math.max(0, Math.min(9000, Number(url.searchParams.get("bps") ?? 0))));
        if (req.method !== "POST") {
          res.statusCode = 405;
          return res.end();
        }
        cli(["--id", oracle, "--source-account", admin, "--send", "yes", "--", "set_shock", "--asset", asset, "--bps", bps])
          .then(() => reply(res, { ok: true, bps }))
          .catch((e) => reply(res, { ok: false, error: String(e) }, 500));
      });

      // POST /api/rescue-xbtc?shield=C...: the demo xBTC holder (lender identity)
      // rescues a pool C loan at the current auction fee (+0.25 % margin).
      server.middlewares.use("/api/rescue-xbtc", async (req, res) => {
        const shield = new URL(req.url ?? "", "http://localhost").searchParams.get("shield") ?? "";
        if (req.method !== "POST" || !/^C[A-Z2-7]{55}$/.test(shield)) {
          res.statusCode = 400;
          return res.end();
        }
        try {
          const q = JSON.parse(await cli(["--id", env.ENGINE, "--source-account", lender, "--send", "no", "--", "quote", "--shield", shield]));
          const h = await (await fetch("https://horizon-testnet.stellar.org/")).json();
          await cli(["--id", env.XBTC, "--source-account", lender, "--send", "yes", "--", "approve", "--from", env.LENDER,
            "--spender", env.ENGINE, "--amount", String(BigInt(q.debt_repaid) * 2n),
            "--live_until_ledger", String(h.history_latest_ledger + 1000)]);
          const done = await cli(["--id", env.ENGINE, "--source-account", lender, "--send", "yes", "--", "accept",
            "--shield", shield, "--rescuer", env.LENDER, "--max_fee", String(BigInt(q.fee) + 25000n)]);
          reply(res, { ok: true, result: JSON.parse(done) });
        } catch (e) {
          reply(res, { ok: false, error: String(e) }, 500);
        }
      });
    },
  };
}

export default defineConfig({
  define: { __NL__: JSON.stringify(env) },
  plugins: [demoShock()],
  server: { fs: { allow: [".", "../robots"] } }, // the page's guardian shares robots/decide.mjs
  build: { target: "es2022" },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
});
