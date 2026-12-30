#!/usr/bin/env node
// ============================================================
// CricTracker — one-command Cloudflare Worker + D1 deploy
//   npm run deploy:cloudflare              deploy + copy Sheet data
//   npm run deploy:cloudflare -- --cutover also point config.deploy.js at it
//
// Sign-in opens in a Chrome incognito window. The organizer password and other
// secrets are generated once and kept OUTSIDE the repo (it is public), in
// ~/.crictracker/production.json. Safe to re-run.
// ============================================================

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKER_DIR = path.join(ROOT, 'worker');
const TOML = path.join(WORKER_DIR, 'wrangler.toml');
const CONFIG = path.join(ROOT, 'config.deploy.js');
const SECRETS_FILE = path.join(os.homedir(), '.crictracker', 'production.json');
const PLACEHOLDER = 'REPLACE_WITH_D1_DATABASE_ID';

function wrangler(args, input) {
  const res = spawnSync('npx', ['wrangler', ...args], { cwd: WORKER_DIR, encoding: 'utf8', input });
  const out = `${res.stdout || ''}${res.stderr || ''}`;
  if (res.status !== 0) throw new Error(`wrangler ${args.slice(0, 3).join(' ')} failed:\n${out}`);
  return out;
}

const signedIn = () => {
  try { return !/not authenticated/i.test(wrangler(['whoami'])); } catch { return false; }
};

function login() {
  return new Promise((resolve, reject) => {
    const child = spawn('npx', ['wrangler', 'login', '--browser=false'], { cwd: WORKER_DIR });
    let out = '', opened = false;
    const onData = (d) => {
      out += d;
      const url = out.match(/https:\/\/dash\.cloudflare\.com\/oauth2\/auth\S+(?=\s)/);
      if (!url || opened) return;
      opened = true;
      const chrome = spawnSync('open', ['-na', 'Google Chrome', '--args', '--incognito', url[0]]);
      if (chrome.status !== 0) spawnSync('open', [url[0]]);
      console.log('Waiting for Cloudflare sign-in in the browser window...');
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', reject);
    child.on('close', () => (signedIn() ? resolve() : reject(new Error('Cloudflare sign-in was not completed in time'))));
  });
}

function loadSecrets() {
  if (fs.existsSync(SECRETS_FILE)) return JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf8'));
  const secrets = {
    ADMIN_USER: 'durga',
    ADMIN_PASSWORD: crypto.randomBytes(8).toString('hex').match(/.{4}/g).join('-'),
    SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
    BACKUP_KEY: crypto.randomBytes(24).toString('hex')
  };
  fs.mkdirSync(path.dirname(SECRETS_FILE), { recursive: true, mode: 0o700 });
  fs.writeFileSync(SECRETS_FILE, JSON.stringify(secrets, null, 2), { mode: 0o600 });
  return secrets;
}

async function organizerToken(url, secrets) {
  // A new workers.dev address and new secrets can take a little while to go live
  for (let i = 0; i < 24; i++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        body: JSON.stringify({ action: 'adminLogin', username: secrets.ADMIN_USER, password: secrets.ADMIN_PASSWORD })
      });
      const data = await res.json();
      if (data.token) return data.token;
    } catch {}
    await new Promise(r => setTimeout(r, 5000));
  }
  throw new Error('Worker deployed, but organizer sign-in is not answering yet. Re-run in a few minutes.');
}

async function main() {
  if (!signedIn()) await login();
  console.log('Signed in to Cloudflare');

  let toml = fs.readFileSync(TOML, 'utf8');
  if (toml.includes(PLACEHOLDER)) {
    const find = () => {
      const out = wrangler(['d1', 'list', '--json']);
      return JSON.parse(out.slice(out.indexOf('['), out.lastIndexOf(']') + 1)).find(d => d.name === 'crictracker');
    };
    if (!find()) wrangler(['d1', 'create', 'crictracker']);
    const db = find();
    if (!db) throw new Error('D1 database was not created');
    fs.writeFileSync(TOML, toml.replace(PLACEHOLDER, db.uuid));
  }
  wrangler(['d1', 'execute', 'crictracker', '--remote', '--file=schema.sql', '--yes']);
  console.log('Database ready');

  const out = wrangler(['deploy']);
  const url = out.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i)?.[0];
  if (!url) throw new Error(`Could not find the workers.dev URL:\n${out}`);
  const secrets = loadSecrets();
  for (const [name, value] of Object.entries(secrets)) wrangler(['secret', 'put', name], `${value}\n`);
  console.log(`Worker live: ${url}`);

  const token = await organizerToken(url, secrets);
  const source = fs.readFileSync(CONFIG, 'utf8').match(/https:\/\/script\.google\.com\/[^'"]+/)?.[0];
  if (source) {
    execFileSync('node', ['scripts/migrate-from-sheets.mjs', `--source=${source}`, `--target=${url}`, `--token=${token}`], { cwd: ROOT, stdio: 'inherit' });
  } else {
    console.log('Site already uses Cloudflare, so Sheet data was not copied again');
  }

  if (process.argv.includes('--cutover')) {
    fs.writeFileSync(CONFIG, `// Production API. This file is public: never put passwords or tokens here.\nconst CRICKET_API_URL = '${url}';\n`);
    console.log('config.deploy.js now points at Cloudflare (commit and push to go live)');
  }
  console.log(`Organizer sign-in and backup key saved in ${SECRETS_FILE}`);
}

main().catch(err => {
  console.error('\nDeploy failed:', err.message);
  process.exit(1);
});
