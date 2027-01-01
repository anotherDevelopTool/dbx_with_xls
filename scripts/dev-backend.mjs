import { spawn } from "node:child_process";

const fullFeatures = process.env.DBX_DEV_FULL_FEATURES === "1";

const env = {
  ...process.env,
  RUST_LOG: process.env.RUST_LOG || "info",
  // Local dev skips heavy PDB debuginfo by default to cut RAM usage, link time,
  // and `target/debug` disk bloat; CI/release builds are unaffected.
  CARGO_PROFILE_DEV_DEBUG: process.env.CARGO_PROFILE_DEV_DEBUG ?? "0",
};

const hasCargoWatch = await commandSucceeds("cargo", ["watch", "--version"]);

if (!hasCargoWatch) {
  console.warn("cargo-watch is not installed; running dbx-web without hot reload. Install with: cargo install cargo-watch");
}

// Fast local dev drops heavy optional features (DynamoDB AWS SDK, MQ admin,
// DuckDB sidecar, system-fonts) while keeping SQLite/MySQL/Postgres/Salesforce/
// Elasticsearch/OpenSearch/etc. Set DBX_DEV_FULL_FEATURES=1 for all features.
const cargoRunArgs = fullFeatures
  ? ["run", "-p", "dbx-web"]
  : ["run", "-p", "dbx-web", "--no-default-features", "--features", "sqlite-sqlcipher"];

if (!fullFeatures) {
  console.info("[dev-backend] Fast dev mode: debug=0, features=sqlite-sqlcipher (set DBX_DEV_FULL_FEATURES=1 for all features)");
}

const args = hasCargoWatch ? ["watch", "-x", cargoRunArgs.join(" ")] : cargoRunArgs;
const child = spawn("cargo", args, {
  cwd: process.cwd(),
  env,
  stdio: "inherit",
});

// Keep signal handling in Node so Windows does not have to parse nested shell quotes.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    child.kill(signal);
  });
}

child.on("error", (error) => {
  console.error(error.stack ?? String(error));
  process.exit(1);
});

child.on("close", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});

function commandSucceeds(command, args) {
  const child = spawn(command, args, {
    cwd: process.cwd(),
    env,
    stdio: "ignore",
  });

  return new Promise((resolve) => {
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}
