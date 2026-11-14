#!/usr/bin/env node
/**
 * unite-db.com static game data fetch probe (JavaScript port of test_unitedb.py).
 *
 * Notes:
 * - unite-db.com endpoints are private/undocumented APIs.
 * - Manual, low-frequency use only (this hits 4 endpoints per run).
 * - Static game data (pokemon/items) only; NOT player stats.
 *
 * Exit codes: 0 = all endpoints OK, 1 = one or more failures.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUTPUT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'output');

const ENDPOINTS = {
  pokemon: 'https://unite-db.com/pokemon.json',
  stats: 'https://unite-db.com/stats.json',
  battle_items: 'https://unite-db.com/battle_items.json',
  held_items: 'https://unite-db.com/held_items.json',
};

const TOP_FIELDS = ['name', 'damage_type'];
const TAG_FIELDS = ['role', 'difficulty', 'range'];
const EXPECTED_ROLES = ['Attacker', 'Speedster', 'All-Rounder', 'Defender', 'Supporter'];

export function getTags(entry) {
  if (!entry || typeof entry !== 'object') return {};
  const tags = entry.tags;
  return tags && typeof tags === 'object' && !Array.isArray(tags) ? tags : {};
}

export function sampleFields(sample) {
  if (!sample || typeof sample !== 'object') return [];
  const found = TOP_FIELDS.filter((field) => field in sample);
  const tags = getTags(sample);
  return [...found, ...TAG_FIELDS.filter((field) => field in tags)];
}

export function collectRoles(data) {
  if (!Array.isArray(data)) return [];
  const roles = new Set();
  for (const entry of data) {
    const role = getTags(entry).role;
    if (role) roles.add(String(role));
  }
  return [...roles].sort();
}

async function fetchJson(url) {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'UniteX-research/0.1 (manual research)' },
    signal: AbortSignal.timeout(30_000),
  });
  const status = response.status;
  const data = await response.json();
  return { status, data };
}

async function main() {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15);
  let okCount = 0;
  let ngCount = 0;

  for (const [name, url] of Object.entries(ENDPOINTS)) {
    console.log(`GET ${url}`);
    try {
      const { status, data } = await fetchJson(url);
      const outPath = path.join(OUTPUT_DIR, `unitedb_${name}_${stamp}.json`);
      fs.writeFileSync(outPath, JSON.stringify(data, null, 2), 'utf8');
      const count = Array.isArray(data) ? data.length : 1;
      console.log(`  status=${status}, items=${count}, saved: ${outPath}`);
      if (Array.isArray(data) && data.length > 0) {
        const fields = sampleFields(data[0]);
        console.log(`  fields: ${fields.length > 0 ? fields.join(', ') : '(none)'}`);
        const roles = collectRoles(data);
        if (roles.length > 0) {
          console.log(`  roles: ${roles.join(', ')}`);
          const missing = EXPECTED_ROLES.filter((role) => !roles.includes(role));
          if (missing.length > 0) console.log(`  missing expected roles: ${missing.join(', ')}`);
        }
      }
      okCount += 1;
    } catch (error) {
      console.log(`  ERROR: ${error.message}`);
      ngCount += 1;
    }
  }

  console.log(`\nresult: ok=${okCount} / failed=${ngCount}`);
  process.exit(ngCount > 0 ? 1 : 0);
}

main();
