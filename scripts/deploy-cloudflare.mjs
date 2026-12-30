#!/usr/bin/env node
// ============================================================
// CricTracker v2 — One-Command Cloudflare Worker + D1 Deployer
// Automates: login check -> D1 creation -> wrangler.toml patch ->
// remote schema init -> secret provisioning -> Worker deploy ->
// live Google Sheet read-only migration & 100% parity check.
//
// Usage:
//   npm run deploy:cloudflare
//   npm run deploy:cloudflare -- --cutover   (also updates config.deploy.js)
// ============================================================

import { execSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WORKER_DIR = path.join(ROOT, 'worker');
const WRANGLER_TOML = path.join(WORKER_DIR, 'wrangler.toml');
const DO_CUTOVER = process.argv.includes('--cutover');

function run(cmd, opts = {}) {
  console.log(`\n> ${cmd}`);
  return execSync(cmd, { cwd: WORKER_DIR, stdio: 'inherit', ...opts });
}

function capture(cmd, opts = {}) {
  return execSync(cmd, { cwd: WORKER_DIR, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...opts });
}

function putSecret(name, value) {
  console.log(`Setting Worker secret: ${name}`);
  const res = spawnSync('npx', ['wrangler', 'secret', 'put', name], {
    cwd: WORKER_DIR,
    input: `${value}\n`,
    encoding: 'utf8',
    stdio: ['pipe', 'inherit', 'inherit']
  });
  if (res.status !== 0) throw new Error(`Failed to set secret ${name}`);
}

async function main() {
  // 1. Ensure wrangler is installed
  if (!fs.existsSync(path.join(WORKER_DIR, 'node_modules', '.bin', 'wrangler'))) {
    run('npm install');
  }

  // 2. Check Cloudflare auth; open browser login if needed
  let authed = false;
  try {
    const who = capture('npx wrangler whoami');
    authed = /Account ID|You are logged in/i.test(who);
  } catch (_) {}

  if (!authed) {
    console.log('\nOpening Cloudflare login in your browser...');
    run('npx wrangler login');
  }

  // 3. Create D1 database if wrangler.toml still has placeholder
  let toml = fs.readFileSync(WRANGLER_TOML, 'utf8');
  if (toml.includes('REPLACE_WITH_D1_DATABASE_ID')) {
    console.log('\nCreating Cloudflare D1 database `crictracker`...');
    let out = '';
    try {
      out = capture('npx wrangler d1 create crictracker');
    } catch (e) {
      // Already exists? Fetch list and look it up
      const list = capture('npx wrangler d1 list --json');
      const dbs = JSON.parse(list);
      const found = dbs.find(d => d.name === 'crictracker');
      if (!found) throw e;
      out = `database_id = "${found.uuid}"`;
    }
    const m = out.match(/database_id\s*=\s*"([0-9a-f-]+)"/i) || out.match(/"uuid"\s*:\s*"([0-9a-f-]+)"/i);
    if (!m) throw new Error(`Could not parse database_id from wrangler output:\n${out}`);
    toml = toml.replace('REPLACE_WITH_D1_DATABASE_ID', m[1]);
    fs.writeFileSync(WRANGLER_TOML, toml, 'utf8');
    console.log(`Updated worker/wrangler.toml with database_id = "${m[1]}"`);
  }

  // 4. Apply D1 schema remotely
  run('npx wrangler d1 execute crictracker --remote --file=schema.sql --yes');

  // 5. Initial deploy (needed before secrets on brand-new workers)
  console.log('\nDeploying Worker...');
  const deployOut = capture('npx wrangler deploy');
  console.log(deployOut);
  const urlMatch = deployOut.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i);
  if (!urlMatch) throw new Error('Could not detect deployed workers.dev URL');
  const workerUrl = urlMatch[0];

  // 6. Provision secrets
  const adminUser = process.env.ADMIN_USER || 'durga';
  const adminPassword = process.env.ADMIN_PASSWORD || 'petals';
  const adminBypass = process.env.ADMIN_BYPASS || 'admin_009';
  const sessionSecret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
  const backupKey = process.env.BACKUP_KEY || crypto.randomBytes(24).toString('hex');

  putSecret('ADMIN_USER', adminUser);
  putSecret('ADMIN_PASSWORD', adminPassword);
  putSecret('ADMIN_BYPASS', adminBypass);
  putSecret('SESSION_SECRET', sessionSecret);
  putSecret('BACKUP_KEY', backupKey);

  // 7. Migrate live Google Sheet data (read-only) & verify 100% parity
  console.log('\nMigrating live Google Sheet snapshot into production D1...');
  execSync(`node scripts/migrate-from-sheets.mjs --target=${workerUrl} --token=${adminBypass}`, {
    cwd: ROOT,
    stdio: 'inherit'
  });

  // 8. Optional frontend cutover
  if (DO_CUTOVER) {
    const deployCfg = path.join(ROOT, 'config.deploy.js');
    fs.writeFileSync(deployCfg, `// Auto-updated by deploy-cloudflare.mjs\nconst CRICKET_API_URL = '${workerUrl}';\n`, 'utf8');
    console.log(`\nUpdated config.deploy.js -> ${workerUrl}`);
  }

  console.log('\n============================================================');
  console.log('CricTracker v2 LIVE on Cloudflare!');
  console.log(`  Worker URL:  ${workerUrl}`);
  console.log(`  Backup URL:  ${workerUrl}?action=exportBackup&key=${backupKey}`);
  console.log(`  BACKUP_KEY:  ${backupKey}   (save this for backup/SheetSync.gs)`);
  if (!DO_CUTOVER) {
    console.log('\nTo switch the live frontend to this Worker:');
    console.log(`  Update CRICKET_API_URL in config.deploy.js to '${workerUrl}' and git push.`);
  }
  console.log('============================================================\n');
}

main().catch(err => {
  console.error('\nDeploy failed:', err.message);
  process.exit(1);
});
