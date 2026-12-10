/**
 * Packaged files live next to the app. On Cloud Run the image filesystem is read-only, so
 * writable copies of input/ + data/ go under TENDERMATCH_ROOT (default /tmp/coal-ash-tendermatch).
 */
const fs = require("fs");
const os = require("os");
const path = require("path");

const packagedRoot = path.join(__dirname, "..");

function needsWritableRoot() {
  if (process.env.TENDERMATCH_ROOT) return true;
  return Boolean(process.env.K_SERVICE || process.env.INSTANCE_CONNECTION_NAME || process.env.STORAGE_BACKEND === "gcs");
}

function writableRoot() {
  if (process.env.TENDERMATCH_ROOT) return process.env.TENDERMATCH_ROOT;
  if (needsWritableRoot()) return path.join(os.tmpdir(), "coal-ash-tendermatch");
  return packagedRoot;
}

function copyIfMissing(from, to) {
  if (!fs.existsSync(from) || fs.existsSync(to)) return;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

/** Prepare writable input/data/output dirs (idempotent). */
function prepare() {
  const root = writableRoot();
  if (root === packagedRoot) {
    for (const dir of ["data", "input", "output", path.join("data", "uploads")]) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    return root;
  }
  for (const dir of ["data", "input", "output", path.join("data", "uploads")]) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  const seedInput = ["websites.xlsx", "keywords.xlsx", "link_overrides.json"];
  for (const name of seedInput) {
    copyIfMissing(path.join(packagedRoot, "input", name), path.join(root, "input", name));
  }
  const seedData = ["store.json", "actions.json", "runs.json", "schedule.json", "site_status.json"];
  for (const name of seedData) {
    copyIfMissing(path.join(packagedRoot, "data", name), path.join(root, "data", name));
  }
  return root;
}

const dataDir = () => path.join(writableRoot(), "data");
const inputDir = () => path.join(writableRoot(), "input");
const outputDir = () => path.join(writableRoot(), "output");

module.exports = { packagedRoot, writableRoot, needsWritableRoot, prepare, dataDir, inputDir, outputDir };
