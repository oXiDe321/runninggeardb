#!/usr/bin/env tsx
/**
 * Auto-Discovery Script — finds new running products from Reddit, Amazon AU,
 * and running news sites. Extracts specs via DeepSeek, enriches with Amazon
 * data, fetches community quotes, and generates full reviews.
 *
 * Usage:
 *   npx tsx scripts/discover-products.ts [--dry-run] [--limit 5] [--min-confidence 0.6]
 *   npx tsx scripts/discover-products.ts --source amazon  # Amazon-only discovery
 *   npx tsx scripts/discover-products.ts --source reddit   # Reddit-only discovery
 */

import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import OpenAI from 'openai';
import * as fs from 'fs';
import * as path from 'path';
import {
  fetchAmazonPage, findInStockListing, isBlockedPage, productUrl, searchResults,
} from './amazon-page';

dotenv.config({ path: '.env.local' });

// ── Clients ────────────────────────────────────────────────────────

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  { auth: { persistSession: false } },
);

const ai = new OpenAI({
  apiKey: process.env.DEEPSEEK_API_KEY,
  baseURL: 'https://api.deepseek.com',
});

// ── Config ─────────────────────────────────────────────────────────

const DELAY = 2500;
const AMAZON_BASE = 'www.amazon.com.au';
const USD_TO_AUD = 1.55; // Convert DeepSeek USD prices to AUD for DB

const KNOWN_BRANDS = [
  'HOKA', 'Nike', 'Salomon', 'Brooks', 'Saucony', 'ASICS', 'Adidas',
  'On', 'New Balance', 'Altra', 'Inov-8', 'La Sportiva', 'Puma',
  'Mizuno', 'Topo Athletic', 'Reebok', 'Black Diamond', 'Nathan',
  'Osprey', 'Ultimate Direction', 'Maurten', 'GU Energy', 'SiS',
  'Precision Fuel', 'Precision Fuel & Hydration', 'Spring Energy',
  'Tailwind', 'Clif', 'Clif Bar', 'Huma', 'Honey Stinger', 'Skratch',
  'Torq', 'High5', 'UltrAspire', 'Patagonia', "Arc'teryx", 'Raidlight',
  'CamelBak', 'Compressport', 'Montane', 'Dynafit', 'The North Face',
  'Orange Mud', 'Naked', 'Neversecond', 'Hammer Nutrition', 'Gatorade',
  'Muir Energy', 'Myprotein', 'Decathlon', 'Styrkr', 'Veloforte',
  'Bonk Breaker', 'Naak', 'Lucho Dillitos', 'Gregory', 'Harrier',
  'Topo', 'GU', 'New Balance', 'Arc\'teryx',
];

// Brand aliases: what Reddit users actually say → canonical brand name
const BRAND_ALIASES: Record<string, string> = {
  'topo': 'Topo Athletic',
  'adizero': 'Adidas',
  'adios': 'Adidas',
  'norda': 'Norda',
  'nnormal': 'Nnormal',
  'craft': 'Craft',
};

const SHOE_KEYWORDS = ['shoe', 'sneaker', 'trainer', 'runner', 'foam', 'midsole', 'stack', 'drop', 'plate', 'carbon', 'lug ', 'outsole'];
const VEST_KEYWORDS = ['vest', 'pack', 'hydration', 'belt', 'carry', 'reservoir', 'bottle', 'bladder', 'flask'];
const GEL_KEYWORDS = ['gel', 'fuel', 'nutrition', 'chew', 'drink mix', 'carb', 'waffle', 'bar', 'energy', 'electrolyte', 'protein bar'];

const REDDIT_QUERIES = [
  'new release', 'just released', 'just dropped', 'now available',
  'first run', 'first impressions', 'initial review', 'in hand',
  'unboxing', 'maiden voyage', 'fresh pickup', 'new pickup',
  'deal alert', 'on sale', 'price drop', 'restock',
];

const SUBREDDITS = ['RunningShoeGeeks', 'trailrunning', 'running', 'ultrarunning'];

// New releases across all three categories. keywordClassify() sorts each
// hit into shoes / vests / gels.
// Brand-led searches surface performance models; generic "running shoes"
// searches mostly return budget, kids' and lifestyle shoes. A different
// slice runs each day (see todaysSearches) to keep Amazon requests low.
const AMAZON_SEARCHES = [
  'HOKA running shoes', 'Nike running shoes men', 'ASICS running shoes',
  'Brooks running shoes', 'Saucony running shoes', 'New Balance FuelCell',
  'On running shoes', 'Adidas Adizero', 'Salomon trail running shoes',
  'Mizuno running shoes', 'Altra running shoes', 'Puma Nitro running shoes',
  'carbon plate racing shoes', 'trail running shoes',
  'trail running vest', 'running hydration vest',
  'energy gel running', 'running energy chews', 'electrolyte drink mix running',
];

function todaysSearches(n = 7): string[] {
  const day = Math.floor(Date.now() / 86_400_000);
  return Array.from({ length: n }, (_, i) => AMAZON_SEARCHES[(day * n + i) % AMAZON_SEARCHES.length]);
}

// ── Types ──────────────────────────────────────────────────────────

interface RawDiscovery {
  source: string;
  source_url: string;
  raw_name: string;
  brand: string;
  model: string;
  table_hint: 'shoes' | 'vests' | 'gels' | null;
  asin?: string;
  image_url?: string;
}

interface ValidatedProduct {
  brand: string;
  model: string;
  table: 'shoes' | 'vests' | 'gels';
  slug: string;
  is_real: boolean;
  confidence: number;
  reasoning: string;
}

interface ExtractedSpecs {
  our_rating: number | null; // null = model gave no rating; never publish with a made-up score
  tagline: string;
  spec_confidence: number;
  // shoes
  discipline?: string;
  drop_mm?: number;
  weight_g?: number;
  stack_heel_mm?: number;
  stack_forefoot_mm?: number;
  carbon_plate?: boolean;
  price_usd?: number;
  terrain?: string;
  // vests
  capacity_l?: number;
  utmb_compliant?: boolean;
  soft_flask_included?: boolean;
  front_pockets?: number;
  back_pockets?: number;
  // gels
  carbs_per_serving_g?: number;
  sodium_mg?: number;
  caffeine_mg?: number;
  calories?: number;
  price_per_serving?: number;
  format?: string;
  real_food?: boolean;
}

interface DiscoveryRun {
  discovered: number;
  deduplicated: number;
  validated: number;
  specs_extracted: number;
  enriched: number;
  inserted: number;
  failed: number;
  products: Array<{ slug: string; table: string; brand: string; model: string; source: string }>;
}

// ── Helpers ────────────────────────────────────────────────────────

function sleep(ms: number) { return new Promise(r => setTimeout(r, ms)); }

function slugify(brand: string, model: string): string {
  return `${brand}-${model}`
    .toLowerCase()
    .replace(/['']/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
}

function keywordClassify(name: string): 'shoes' | 'vests' | 'gels' | null {
  const lower = name.toLowerCase();
  let scores: Record<string, number> = { shoes: 0, vests: 0, gels: 0 };
  for (const kw of SHOE_KEYWORDS) if (lower.includes(kw)) scores.shoes++;
  for (const kw of VEST_KEYWORDS) if (lower.includes(kw)) scores.vests++;
  for (const kw of GEL_KEYWORDS) if (lower.includes(kw)) scores.gels++;
  const max = Math.max(scores.shoes, scores.vests, scores.gels);
  if (max === 0) return null;
  if (scores.shoes === max) return 'shoes';
  if (scores.vests === max) return 'vests';
  return 'gels';
}

function extractProductName(title: string): { brand: string; model: string; raw_name: string } | null {
  const sorted = [...KNOWN_BRANDS].sort((a, b) => b.length - a.length);
  const cleanTitle = title.replace(/[–—]/g, '-').replace(/\s+/g, ' ').trim();

  for (const brand of sorted) {
    // Case-insensitive brand match at word boundary or start
    const escaped = brand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const brandRe = new RegExp(`(?:^|\\s)(${escaped})(?:\\s+|$)`, 'i');
    const brandMatch = cleanTitle.match(brandRe);
    if (!brandMatch) continue;

    const afterBrand = cleanTitle.slice(brandMatch.index! + brandMatch[0].length);

    // Extract model: everything up to a stop word or end of string
    const stopWords = [
      'review', 'first run', 'initial', 'impressions', 'new colorway',
      'colorway', 'colourway', 'just dropped', 'now available', 'release',
      'deal', 'sale', 'specs', 'preview', 'restock', 'unbox', 'comparison',
      'vs', 'versus', 'check', 'official', 'confirmed', 'leak', 'early',
      'rumor', 'prototype', 'sample', '2025', '2026', '2027',
      '- specs', '- first', '- new', '- review', '- just', '- now',
    ];

    let model = afterBrand;
    let bestCut = afterBrand.length;
    for (const sw of stopWords) {
      const idx = afterBrand.toLowerCase().indexOf(sw);
      if (idx > 0 && idx < bestCut) bestCut = idx;
    }
    model = afterBrand.slice(0, bestCut).trim();

    // Clean up
    model = model.replace(/^[-–—\s]+|[-–—\s]+$/g, '');
    model = model.replace(/^(the|a|an)\s+/i, '');
    model = model.replace(/\s+/g, ' ').trim();

    if (model.length < 2) continue;

    // Apply brand alias
    const matchedBrandLower = brandMatch[1].toLowerCase();
    const canonicalBrand = BRAND_ALIASES[matchedBrandLower] || brand;
    return { brand: canonicalBrand, model, raw_name: `${canonicalBrand} ${model}` };
  }
  return null;
}

// ── Phase 1: Discovery ────────────────────────────────────────────

// Reddit asks API clients for a unique, descriptive User-Agent.
const REDDIT_API_UA = 'node:runninggeardb-discovery:1.1 (+https://runninggeardb.com)';

/**
 * App-only OAuth token when REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET are
 * set (a "script" app at reddit.com/prefs/apps). Reddit refuses most
 * logged-out requests from servers, so without one the public JSON
 * endpoints often answer 403.
 */
async function redditToken(): Promise<string | null> {
  const id = process.env.REDDIT_CLIENT_ID;
  const secret = process.env.REDDIT_CLIENT_SECRET;
  if (!id || !secret) return null;
  try {
    const res = await fetch('https://www.reddit.com/api/v1/access_token', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': REDDIT_API_UA,
      },
      body: 'grant_type=client_credentials',
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      console.warn(`   ⚠ Reddit token request failed: HTTP ${res.status}`);
      return null;
    }
    const json = (await res.json()) as { access_token?: string };
    return json.access_token ?? null;
  } catch (e) {
    console.warn(`   ⚠ Reddit token request failed: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

type RedditListing = { data?: { children?: Array<{ data?: { title?: string; permalink?: string } }> } };

export async function discoverFromReddit(): Promise<RawDiscovery[]> {
  const results: RawDiscovery[] = [];
  const seen = new Set<string>();
  const token = await redditToken();
  const base = token ? 'https://oauth.reddit.com' : 'https://www.reddit.com';
  const suffix = token ? '' : '.json';
  console.log(`   Reddit via ${token ? 'OAuth API' : 'public JSON (no REDDIT_CLIENT_ID set)'}`);

  let failures = 0;
  let requests = 0;
  for (const sub of SUBREDDITS) {
    for (const query of REDDIT_QUERIES.slice(0, 6)) {
      const url = `${base}/r/${sub}/search${suffix}?q=${encodeURIComponent(query)}&restrict_sr=1&sort=new&t=month&limit=50&raw_json=1`;
      requests++;
      try {
        await sleep(DELAY);
        const res = await fetch(url, {
          headers: {
            'User-Agent': REDDIT_API_UA,
            Accept: 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          redirect: 'manual', // a redirect here is to the login page
          signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) {
          failures++;
          console.warn(`   ⚠ Reddit r/${sub} "${query}": HTTP ${res.status}`);
          // Refused outright (403/401/redirect): the rest will be too.
          if ([401, 403].includes(res.status) || (res.status >= 300 && res.status < 400)) {
            console.warn('   ⚠ Reddit refused the request; skipping the remaining Reddit searches.');
            return results;
          }
          continue;
        }
        const json = (await res.json()) as RedditListing;
        for (const child of json.data?.children ?? []) {
          const title = child.data?.title?.trim();
          const link = child.data?.permalink;
          if (!title || !link || seen.has(link)) continue;
          seen.add(link);
          const extracted = extractProductName(title);
          if (!extracted) continue;
          results.push({
            source: `r/${sub}`,
            source_url: `https://www.reddit.com${link}`,
            raw_name: extracted.raw_name,
            brand: extracted.brand,
            model: extracted.model,
            table_hint: keywordClassify(title + ' ' + extracted.raw_name),
          });
        }
      } catch (e) {
        failures++;
        console.warn(`   ⚠ Reddit r/${sub} "${query}": ${e instanceof Error ? e.message : e}`);
      }
    }
  }
  if (failures) console.warn(`   ⚠ Reddit: ${failures} of ${requests} searches failed`);
  return results;
}

// Words in Amazon titles that aren't part of the model name.
const AMAZON_NOISE = /\b(?:men'?s|mens|women'?s|womens|unisex|adult|kids'?|running|trail|road|shoes?|sneakers?|trainers?|athletic|sports?|hydration|vests?|packs?|energy|gels?|chews?|new|release|lightweight|cushioned|comfortable|comfort|casual|lifestyle|performance|walking|hiking|gym|man|woman|men|women|and|with|for)\b/gi;

/**
 * Brand and model from an Amazon result title such as "Men's Fresh Foam X
 * 1080 V14 Running Shoe, Black, 10 US". Cuts at the first separator (size,
 * colour and pack size follow it) and drops generic words.
 */
export function amazonProductName(title: string): { brand: string; model: string; raw_name: string } | null {
  // Amazon sometimes runs words together ("Clifton 10Sneaker", "Bondi 9 SneakerMan").
  const unglued = title.replace(/([a-z0-9])(Sneakers?|Shoes?|Running|Trainers?|Man|Woman|Mens?|Womens?)\b/g, '$1 $2');
  const head = unglued.split(/\s*(?:,|\||\(|\[|\s-\s|\s–\s|\b(?:box|pack|case) of\b|\bcompatible\b|\b\d+\s*x\s)\s*/i)[0];
  const found = extractProductName(head.replace(/\b(?:men'?s|mens|women'?s|womens|unisex)\b/gi, ' '));
  if (!found) return null;
  const model = found.model.replace(AMAZON_NOISE, ' ').replace(/\s+/g, ' ').trim()
    // "BLOKS" -> "Bloks"; short codes like GTX or PF30 stay as they are.
    .replace(/\b[A-Z]{4,}\b/g, (w) => w[0] + w.slice(1).toLowerCase());
  // Needs a real name, not just a product code or a lone word like "Pro".
  if (model.length < 3 || !/[a-z]{3}/i.test(model)) return null;
  return { brand: found.brand, model, raw_name: `${found.brand} ${model}` };
}

// Shoes for other sports that turn up in brand searches (New Balance's
// "FuelCell" range includes baseball, softball and tennis shoes).
const NOT_RUNNING = /\b(baseball|softball|tennis|golf|cricket|football|soccer|rugby|basketball|volleyball|pickleball|padel|squash|badminton|netball|cleats?|turf|court|walking|hiking|boots?|slides?|sandals?|slippers?|kids|youth|toddler|junior|grade school|lifestyle)\b/i;

/** Round-robin: first result of each search, then the second of each, ... */
export function interleave<T>(lists: T[][]): T[] {
  const out: T[] = [];
  for (let i = 0; lists.some(l => i < l.length); i++) {
    for (const l of lists) if (i < l.length) out.push(l[i]);
  }
  return out;
}

export async function discoverFromAmazon(): Promise<RawDiscovery[]> {
  const perSearch: RawDiscovery[][] = [];
  let offSport = 0;
  const seen = new Set<string>();

  for (const query of todaysSearches()) {
    await sleep(DELAY);
    const page = await fetchAmazonPage(`https://${AMAZON_BASE}/s?k=${encodeURIComponent(query)}`);
    if (page.status !== 'ok') {
      console.warn(`   ⚠ Amazon "${query}": ${page.status === 'error' ? page.reason : page.status}`);
      continue;
    }
    if (isBlockedPage(page.html)) {
      console.warn(`   ⚠ Amazon "${query}": captcha page`);
      continue;
    }
    const cards = searchResults(page.html).filter((r) => !r.sponsored);
    if (cards.length === 0) {
      console.warn(`   ⚠ Amazon "${query}": no result cards parsed (markup change?)`);
      continue;
    }
    const results: RawDiscovery[] = [];
    perSearch.push(results);
    for (const { asin, title } of cards) {
      if (seen.has(asin)) continue;
      seen.add(asin);
      if (NOT_RUNNING.test(title)) { offSport++; continue; }
      const extracted = amazonProductName(title);
      if (!extracted) continue;
      results.push({
        source: 'amazon-search',
        source_url: productUrl(asin),
        raw_name: extracted.raw_name,
        brand: extracted.brand,
        model: extracted.model,
        table_hint: keywordClassify(`${query} ${title}`) || 'shoes',
        asin,
      });
    }
  }
  if (offSport) console.log(`   Amazon: skipped ${offSport} non-running results (baseball, tennis, kids', ...)`);
  // Mix searches so one brand's page can't fill the whole validation batch.
  return interleave(perSearch);
}

// ── Phase 2: Deduplication ────────────────────────────────────────

// Different names for the same brand, mapped to the name our slugs use.
const KEY_BRAND_ALIASES: Array<[RegExp, string]> = [
  [/\bscience in sport\b/g, 'sis'],
  [/\bgu energy( labs)?\b/g, 'gu'],
  [/\bprecision fuel (and )?hydration\b/g, 'precision fuel'],
  [/\bprecision hydration\b/g, 'precision fuel'],
  [/\bclif bar( and company)?\b/g, 'clif'],
  [/\bskratch labs\b/g, 'skratch'],
  [/\bthe north face\b/g, 'tnf'],
  [/\btopo athletic\b/g, 'topo'],
  [/\bnb\b/g, 'new balance'], // old slugs like nb-fuelcell-rebel-v5
  [/\bon running\b/g, 'on'],
];
// The brand name and slug prefix the site already uses for brands that go by
// several names, so new products sit next to the existing ones.
const CANONICAL_BRANDS: Array<[RegExp, string, string]> = [
  [/^(science in sport|sis)\b/i, 'SiS', 'sis'],
  [/^gu( energy)?( labs)?$/i, 'GU Energy', 'gu'],
  [/^precision (fuel|hydration)\b/i, 'Precision Fuel', 'precision-fuel'],
  [/^clif( bar)?\b/i, 'Clif', 'clif'],
  [/^skratch( labs)?$/i, 'Skratch Labs', 'skratch'],
  [/^topo( athletic)?$/i, 'Topo Athletic', 'topo'],
];

function canonicalBrand(raw: string): { display: string; slug: string } {
  const b = raw.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/&/g, 'and').replace(/\s+/g, ' ').trim();
  for (const [re, display, slug] of CANONICAL_BRANDS) if (re.test(b)) return { display, slug };
  return { display: raw.replace(/\s*\([^)]*\)\s*/g, ' ').trim(), slug: b };
}

// Words that don't tell two products apart ("GU Energy Original Gel" = "GU Original Gel").
const FILLER_TOKENS = new Set(['energy', 'labs', 'nutrition', 'original', 'gel', 'gels', 'dual', 'source', 'endurance', 'running', 'shoe', 'shoes', 'mens', 'men', 'womens', 'the', 'and', 'co', 'company']);

function keyTokens(name: string): string[] {
  let t = name.toLowerCase().replace(/&/g, ' and ').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ');
  for (const [re, to] of KEY_BRAND_ALIASES) t = t.replace(re, to);
  t = t.replace(/\b(caffeine|caffeinated|caff)\b/g, 'caf');
  t = t.replace(/\b([a-z]{1,3}) (\d+)\b/g, '$1$2'); // "PF 30" = "PF30"
  return [...new Set(t.split(' ').filter(w => w && !FILLER_TOKENS.has(w)))];
}

/** Brand-alias-aware, order-independent key for a product name or slug. */
export function productKey(name: string): string {
  return keyTokens(name).sort().join(' ');
}

/**
 * A shoe's model line and version: "New Balance FuelCell Rebel v5" ->
 * { line: 'balance fuelcell new rebel', version: 5 }. Null if there's no
 * trailing version number.
 */
export function modelVersion(name: string): { line: string; version: number } | null {
  const tokens = keyTokens(name);
  const last = tokens[tokens.length - 1];
  const m = last?.match(/^v?(\d{1,2})$/);
  if (!m || tokens.length < 3) return null;
  return { line: tokens.slice(0, -1).sort().join(' '), version: Number(m[1]) };
}

/** Name of a newer version of the same shoe in `others`, if there is one. */
function newerVersion(name: string, others: Iterable<[string, number, string]>): string | null {
  const mv = modelVersion(name);
  if (!mv) return null;
  for (const [line, version, label] of others) if (line === mv.line && version > mv.version) return label;
  return null;
}

type ExistingProducts = {
  exact: Set<string>;
  normalized: Map<string, string>;
  keys: Map<string, string>;
  shoeVersions: Array<[string, number, string]>; // [model line, version, slug]
};

async function getExistingSlugs(): Promise<ExistingProducts> {
  const exact = new Set<string>();
  const normalized = new Map<string, string>();
  const keys = new Map<string, string>();
  const shoeVersions: Array<[string, number, string]> = [];
  const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

  // Unpublished rows count too: their slugs are taken.
  for (const table of ['shoes', 'vests', 'gels'] as const) {
    const { data, error } = await supabase.from(table).select('slug');
    if (error) throw new Error(`loading ${table} slugs: ${error.message}`);
    for (const row of data ?? []) {
      exact.add(row.slug);
      normalized.set(normalize(row.slug), row.slug);
      keys.set(productKey(row.slug.replace(/-/g, ' ')), row.slug);
      const mv = table === 'shoes' ? modelVersion(row.slug.replace(/-/g, ' ')) : null;
      if (mv) shoeVersions.push([mv.line, mv.version, row.slug]);
    }
  }
  return { exact, normalized, keys, shoeVersions };
}

function isDuplicate(slug: string, existing: ExistingProducts): string | null {
  if (existing.exact.has(slug)) return 'exact match';
  const norm = slug.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (existing.normalized.has(norm)) return `normalized match: ${existing.normalized.get(norm)}`;
  const key = productKey(slug.replace(/-/g, ' '));
  if (existing.keys.has(key)) return `same product: ${existing.keys.get(key)}`;
  // Near-match check
  for (const [n, orig] of existing.normalized) {
    if (Math.abs(n.length - norm.length) <= 3 && levenshtein(norm, n) < 3) {
      return `near match: ${orig}`;
    }
  }
  return null;
}

// ── Phase 3: Validation ───────────────────────────────────────────

async function validateProduct(r: RawDiscovery): Promise<ValidatedProduct | null> {
  const slug = slugify(r.brand, r.model);
  const hint = r.table_hint ? `It appears to be a running ${r.table_hint}. ` : '';

  const prompt = `You are a running gear product validator for a site that reviews performance running gear. Decide whether this is a real, commercially-released product that belongs on it.

Accept: adult running shoes (road, trail, racing), running hydration vests/packs, and running fuel (gels, chews, drink mixes).
Reject (is_real=false): kids'/youth models, hiking or walking shoes and boots (unless sold as trail running shoes), lifestyle/casual sneakers, gym, tennis or court shoes, apparel, accessories, and entry-level budget models sold mainly as everyday sneakers.

Product name: ${r.raw_name}
Source: ${r.source}
${hint}

Reply in JSON only:
{"is_real":true/false,"brand":"corrected brand","model":"corrected model without gender, colour or size","type":"shoe|vest|gel","confidence":0.0-1.0,"reasoning":"one sentence"}`;

  try {
    const response = await ai.chat.completions.create({
      model: process.env.DEEPSEEK_MODEL ?? 'deepseek-flash',
      max_tokens: 400,
      response_format: { type: 'json_object' },
      temperature: 0.1,
      messages: [{ role: 'user', content: prompt }],
    });

    const text = response.choices[0].message.content || '';
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return null;

    const parsed = JSON.parse(jsonMatch[0]);
    if (!parsed.is_real || parsed.confidence < 0.5) return null;

    const brand = canonicalBrand(parsed.brand || r.brand);
    const model = String(parsed.model || r.model).replace(/^\s*\(sis\)\s*/i, '');
    return {
      brand: brand.display,
      model,
      table: parsed.type === 'shoe' ? 'shoes' : parsed.type === 'vest' ? 'vests' : 'gels',
      slug: slugify(brand.slug, model),
      is_real: true,
      confidence: parsed.confidence || 0.7,
      reasoning: parsed.reasoning || '',
    };
  } catch (e) {
    console.warn(`      ! validate ${r.brand} ${r.model}: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

// ── Phase 4: Spec Extraction ──────────────────────────────────────

async function extractSpecs(v: ValidatedProduct): Promise<ExtractedSpecs | null> {
  const fieldSets: Record<string, string> = {
    shoes: `discipline (trail/road/hyrox/track/road-to-trail/parkrun), drop_mm, weight_g, stack_heel_mm, stack_forefoot_mm, carbon_plate (true/false), price_usd, terrain (short), tagline (under 30 chars), our_rating (1.0-10.0 with one decimal, from community & reviewer consensus: 7.0 is an average product, 9+ only for category leaders; don't default to a round number)`,
    vests: `capacity_l, weight_g, price_usd, utmb_compliant (true/false), soft_flask_included (true/false), front_pockets, back_pockets, tagline (under 30 chars), our_rating (1.0-10.0 with one decimal, from community & reviewer consensus: 7.0 is an average product, 9+ only for category leaders; don't default to a round number)`,
    gels: `carbs_per_serving_g, sodium_mg, caffeine_mg, calories, price_per_serving, format (gel/chew/drink/bar/waffle/solid), real_food (true/false), tagline (under 30 chars), our_rating (1.0-10.0 with one decimal, from community & reviewer consensus: 7.0 is an average product, 9+ only for category leaders; don't default to a round number)`,
  };

  const prompt = `You are extracting structured specifications from your training data. For ${v.brand} ${v.model} (${v.table}), extract these fields using your knowledge of product specs, reviews, and manufacturer data.

Type: ${v.table}
Fields: ${fieldSets[v.table]}

Where uncertain, use null. Do NOT guess values. Only return specs you're confident about.

Reply with a single JSON object whose keys are exactly the field names above (numbers as plain numbers, no units; unknown values as null). No comments, no code fences.`;

  let text = '';
  try {
    const response = await ai.chat.completions.create({
      model: process.env.DEEPSEEK_MODEL ?? 'deepseek-flash',
      max_tokens: 4000, // flash spends tokens reasoning before the JSON
      temperature: 0.1,
      response_format: { type: 'json_object' },
      messages: [{ role: 'user', content: prompt }],
    });

    text = response.choices[0].message.content || '';
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error(`no JSON object in reply (finish_reason=${response.choices[0].finish_reason})`);

    const s = JSON.parse(jsonMatch[0]);

    // Count how many spec fields are non-null
    let filled = 0, total = 0;
    const keys = Object.keys(fieldSets[v.table]).length > 0 ? [] : [];
    for (const k of Object.keys(s)) {
      if (k === 'tagline' || k === 'our_rating') continue;
      total++;
      if (s[k] !== null && s[k] !== undefined) filled++;
    }

    return {
      our_rating: typeof s.our_rating === 'number' ? Math.min(10, Math.max(1, s.our_rating)) : null,
      tagline: typeof s.tagline === 'string' ? s.tagline : '',
      spec_confidence: total > 0 ? filled / total : 0.3,
      // shoes
      discipline: s.discipline || undefined,
      drop_mm: typeof s.drop_mm === 'number' ? s.drop_mm : undefined,
      weight_g: typeof s.weight_g === 'number' ? s.weight_g : undefined,
      stack_heel_mm: typeof s.stack_heel_mm === 'number' ? s.stack_heel_mm : undefined,
      stack_forefoot_mm: typeof s.stack_forefoot_mm === 'number' ? s.stack_forefoot_mm : undefined,
      carbon_plate: typeof s.carbon_plate === 'boolean' ? s.carbon_plate : undefined,
      price_usd: typeof s.price_usd === 'number' ? s.price_usd : undefined,
      terrain: s.terrain || undefined,
      // vests
      capacity_l: typeof s.capacity_l === 'number' ? s.capacity_l : undefined,
      utmb_compliant: typeof s.utmb_compliant === 'boolean' ? s.utmb_compliant : undefined,
      soft_flask_included: typeof s.soft_flask_included === 'boolean' ? s.soft_flask_included : undefined,
      front_pockets: typeof s.front_pockets === 'number' ? s.front_pockets : undefined,
      back_pockets: typeof s.back_pockets === 'number' ? s.back_pockets : undefined,
      // gels
      carbs_per_serving_g: typeof s.carbs_per_serving_g === 'number' ? s.carbs_per_serving_g : undefined,
      sodium_mg: typeof s.sodium_mg === 'number' ? s.sodium_mg : undefined,
      caffeine_mg: typeof s.caffeine_mg === 'number' ? s.caffeine_mg : undefined,
      calories: typeof s.calories === 'number' ? s.calories : undefined,
      price_per_serving: typeof s.price_per_serving === 'number' ? s.price_per_serving : undefined,
      format: s.format || undefined,
      real_food: typeof s.real_food === 'boolean' ? s.real_food : undefined,
    };
  } catch (e) {
    // Log why, with the start of the reply, so a failing run is debuggable.
    console.warn(`      ! specs ${v.brand} ${v.model}: ${e instanceof Error ? e.message : e}`);
    if (text) console.warn(`        reply: ${text.slice(0, 300).replace(/\s+/g, ' ')}`);
    return null;
  }
}

function meetsMinSpecs(specs: ExtractedSpecs, table: string): boolean {
  if (!specs || specs.spec_confidence < 0.3) return false;
  if (table === 'shoes') {
    const fields = [specs.weight_g, specs.drop_mm, specs.price_usd, specs.discipline];
    return fields.filter(f => f != null).length >= 3;
  }
  if (table === 'vests') {
    const fields = [specs.capacity_l, specs.weight_g, specs.price_usd];
    return fields.filter(f => f != null).length >= 2;
  }
  if (table === 'gels') {
    const fields = [specs.carbs_per_serving_g, specs.caffeine_mg, specs.calories, specs.price_per_serving];
    return fields.filter(f => f != null).length >= 2;
  }
  return false;
}

// ── Phase 5: Amazon Enrichment ────────────────────────────────────

async function enrichWithAmazon(brand: string, model: string): Promise<{ asin: string; imageUrl: string; amazonUrl: string } | null> {
  // Only link a listing that is for this product and can be bought now. The
  // first search hit is often sponsored, a different version, or a sold-out
  // size, which is how dead links ended up on review pages.
  const listing = await findInStockListing(brand, model, { delayMs: 1500 });
  if (!listing) return null;
  return { asin: listing.asin, imageUrl: listing.imageUrl ?? '', amazonUrl: listing.url };
}

// ── Phase 6: Insert + Generate Content ─────────────────────────────

async function insertProduct(
  table: 'shoes' | 'vests' | 'gels',
  v: ValidatedProduct,
  specs: ExtractedSpecs,
  imageUrl: string,
  amazonUrl: string,
): Promise<string | null> {
  const now = new Date().toISOString();
  // Convert USD prices (from DeepSeek) to AUD for DB storage
  const audPrice = specs.price_usd ? Math.round(specs.price_usd * USD_TO_AUD / 5) * 5 : null;
  const audPerServing = specs.price_per_serving ? Math.round(specs.price_per_serving * USD_TO_AUD) : null;
  const base: Record<string, any> = {
    brand: v.brand,
    slug: v.slug,
    our_rating: specs.our_rating,
    tagline: specs.tagline || null,
    image_url: imageUrl || null,
    amazon_url: amazonUrl || null,
    published: true,
    ai_drafted_at: now,
  };

  if (table === 'shoes') {
    Object.assign(base, {
      model: v.model,
      discipline: specs.discipline || 'trail',
      drop_mm: specs.drop_mm ?? null,
      weight_g: specs.weight_g ?? null,
      stack_heel_mm: specs.stack_heel_mm ?? null,
      stack_forefoot_mm: specs.stack_forefoot_mm ?? null,
      carbon_plate: specs.carbon_plate ?? false,
      price_usd: audPrice,
      terrain: specs.terrain || null,
    });
  } else if (table === 'vests') {
    Object.assign(base, {
      model: v.model,
      capacity_l: specs.capacity_l ?? null,
      weight_g: specs.weight_g ?? null,
      price_usd: audPrice,
      utmb_compliant: specs.utmb_compliant ?? false,
      soft_flask_included: specs.soft_flask_included ?? false,
      front_pockets: specs.front_pockets ?? null,
      back_pockets: specs.back_pockets ?? null,
    });
  } else {
    Object.assign(base, {
      product: v.model,
      carbs_per_serving_g: specs.carbs_per_serving_g ?? null,
      sodium_mg: specs.sodium_mg ?? null,
      caffeine_mg: specs.caffeine_mg ?? 0,
      calories: specs.calories ?? null,
      price_per_serving: audPerServing,
      format: specs.format || null,
      real_food: specs.real_food ?? false,
    });
  }

  const { data, error } = await supabase.from(table).upsert(base, { onConflict: 'slug' }).select('id').single();
  if (error) throw new Error(error.message);
  return data.id;
}

async function generateReviewForProduct(
  table: 'shoes' | 'vests' | 'gels',
  productId: string,
  brand: string,
  model: string,
  specs: ExtractedSpecs,
): Promise<string> {
  // Fetch alternatives
  const { data: alternatives } = await supabase
    .from(table)
    .select('*')
    .eq('published', true)
    .neq('id', productId)
    .order('our_rating', { ascending: false })
    .limit(3);

  // Fetch community quotes if any exist
  const { data: quotes } = await supabase
    .from('community_quotes')
    .select('source, source_url, user_handle, body, votes, sentiment')
    .eq('product_table', table)
    .eq('product_id', productId)
    .order('display_order', { ascending: true })
    .limit(5);

  // Build product object matching formatSpecs expectations
  const product: any = {
    brand,
    model,
    ...specs,
  };

  return generateReview(table, product, alternatives || [], (quotes as any) || []);
}

// Re-export of generateReview pattern (used above)
function formatSpecs(table: string, product: any): string {
  if (table === 'shoes') {
    const parts = [
      `Weight: ${product.weight_g ?? '?'}g`,
      `Drop: ${product.drop_mm ?? '?'}mm`,
      `Stack: ${product.stack_heel_mm ?? '?'}/${product.stack_forefoot_mm ?? '?'}mm`,
    ];
    if (product.carbon_plate) parts.push('Carbon plate');
    parts.push(`Price: $${product.price_usd ?? '?'}`);
    parts.push(`Rating: ${product.our_rating ?? '?'}/10`);
    return parts.join(', ');
  }
  if (table === 'vests') {
    const parts = [
      `Capacity: ${product.capacity_l ?? '?'}L`,
      `Weight: ${product.weight_g ?? '?'}g`,
      `Pockets: ${product.front_pockets ?? '?'}F/${product.back_pockets ?? '?'}B`,
    ];
    if (product.utmb_compliant) parts.push('UTMB compliant');
    if (product.soft_flask_included) parts.push('Soft flasks included');
    parts.push(`Price: $${product.price_usd ?? '?'}`);
    parts.push(`Rating: ${product.our_rating ?? '?'}/10`);
    return parts.join(', ');
  }
  if (table === 'gels') {
    const parts = [
      `Carbs: ${product.carbs_per_serving_g ?? '?'}g`,
      `Sodium: ${product.sodium_mg ?? '?'}mg`,
      `Caffeine: ${product.caffeine_mg ?? 0}mg`,
    ];
    if (product.format) parts.push(`Format: ${product.format}`);
    if (product.real_food) parts.push('Real food');
    parts.push(`Price: $${product.price_per_serving ?? '?'}/serving`);
    parts.push(`Rating: ${product.our_rating ?? '?'}/10`);
    return parts.join(', ');
  }
  return '';
}

async function generateReview(
  table: 'shoes' | 'vests' | 'gels',
  product: any,
  alternatives: any[],
  communityQuotes?: any[],
): Promise<string> {
  const specs = formatSpecs(table, product);
  const altText = alternatives
    .map((alt: any) => {
      const altSpecs = formatSpecs(table, alt);
      const name = table === 'gels' ? alt.product : alt.model;
      return `- ${alt.brand} ${name}: ${altSpecs} (Rating: ${alt.our_rating || 'N/A'}/10)`;
    })
    .join('\n');

  let communitySection = '';
  if (communityQuotes && communityQuotes.length > 0) {
    const quoteText = communityQuotes
      .map((q: any) => `"${q.body}" —${q.user_handle || 'anonymous'} via ${q.source}${q.votes ? ` (+${q.votes})` : ''}`)
      .join('\n\n');
    communitySection = `\nReal community quotes (use these in "What the Community Says"):\n${quoteText}\n`;
  } else {
    communitySection = `\nNote: This is a newly discovered product with limited community discussion. Be honest about this. Do NOT fabricate quotes.\n`;
  }

  const name = table === 'gels' ? `${product.brand} ${product.model}` : `${product.brand} ${product.model}`;

  const prompt = `You are writing a data-driven product analysis for a running gear database. No first-person review. No human tester.

Product: ${name}
Specs: ${specs}
${product.discipline ? `Discipline: ${product.discipline}` : ''}

Alternatives for comparison:
${altText}
${communitySection}
Write a 1000-1400 word analysis in Markdown. Structure: ## Overview, ## Specs Breakdown, ## What the Community Says, ## Pros, ## Cons, ## Vs Alternatives, ## Verdict.

Critical rules:
- NEVER use "I", "we", "our team", "in testing", or first-person language
- NEVER invent testing anecdotes or personal experiences
- ALWAYS attribute claims to community sources
- ALWAYS ground analysis in spec numbers
- Use short paragraphs (2-3 sentences max)
- Be genuinely critical
- No affiliate CTAs`;

  const response = await ai.chat.completions.create({
    model: process.env.DEEPSEEK_MODEL ?? 'deepseek-flash',
    max_tokens: 2500,
    temperature: 0.5,
    messages: [{ role: 'user', content: prompt }],
  });

  return response.choices[0].message.content || '';
}

// ── Main ──────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const limitArg = args.indexOf('--limit');
  const limit = limitArg >= 0 ? parseInt(args[limitArg + 1]) : 10;
  const confIdx = args.indexOf('--min-confidence');
  const minConfidence = confIdx >= 0 ? parseFloat(args[confIdx + 1]) : 0.6;
  const srcIdx = args.indexOf('--source');
  const sourceFilter = srcIdx >= 0 ? args[srcIdx + 1] : null;

  const startTime = Date.now();
  const run: DiscoveryRun = { discovered: 0, deduplicated: 0, validated: 0, specs_extracted: 0, enriched: 0, inserted: 0, failed: 0, products: [] };

  console.log('\n🔍 RunningGearDB — Product Discovery');
  console.log(`   Limit: ${limit} · Min confidence: ${minConfidence}`);
  if (dryRun) console.log('   DRY RUN — no DB writes');
  console.log('');

  // ── Phase 1: Discovery ─────────────────────────────────────────
  console.log('── Phase 1: Discovery ──');

  let discoveries: RawDiscovery[] = [];

  if (!sourceFilter || sourceFilter === 'reddit') {
    console.log('   Searching Reddit...');
    const reddit = await discoverFromReddit();
    console.log(`   Reddit: ${reddit.length} candidates`);
    discoveries.push(...reddit);
  }

  if (!sourceFilter || sourceFilter === 'amazon') {
    console.log('   Scraping Amazon AU...');
    const amazon = await discoverFromAmazon();
    console.log(`   Amazon: ${amazon.length} candidates`);
    discoveries.push(...amazon);
  }

  // Every source coming back empty means discovery is broken (blocked,
  // or the page markup changed), not that nothing was released. Fail the
  // run so it shows up red in GitHub Actions instead of passing quietly.
  if (discoveries.length === 0) {
    console.error('\n✗ Every discovery source returned 0 candidates. Check the warnings above.');
    process.exitCode = 1;
    return;
  }

  // Deduplicate by slug within discoveries
  const seenSlugs = new Set<string>();
  discoveries = discoveries.filter(d => {
    const slug = slugify(d.brand, d.model);
    if (seenSlugs.has(slug)) return false;
    seenSlugs.add(slug);
    return true;
  });

  run.discovered = discoveries.length;
  console.log(`   Total unique: ${discoveries.length}\n`);

  // ── Phase 2: Deduplication ─────────────────────────────────────
  console.log('── Phase 2: Deduplication ──');
  const existing = await getExistingSlugs();
  console.log(`   ${existing.exact.size} existing slugs in DB`);

  const seenKeys = new Set<string>();
  const novel = discoveries.filter(d => {
    const slug = slugify(d.brand, d.model);
    const key = productKey(`${d.brand} ${d.model}`);
    if (isDuplicate(slug, existing) || seenKeys.has(key)) { run.deduplicated++; return false; }
    seenKeys.add(key);
    return true;
  });
  console.log(`   ${novel.length} novel candidates\n`);

  if (novel.length === 0) {
    console.log('No new products found. Done.\n');
    return;
  }

  // Try candidates until we hit the limit of successful insertions
  const batch = novel.slice(0, limit * 3); // Over-sample since some will fail validation

  // ── Phase 3: Validation ────────────────────────────────────────
  console.log('── Phase 3: Validation ──');
  const validated: Array<{ v: ValidatedProduct; discovery: RawDiscovery }> = [];

  for (const d of batch) {
    if (validated.length >= limit * 2) break; // Got enough valid candidates
    process.stdout.write(`   ${d.raw_name} ... `);
    await sleep(DELAY);
    const v = await validateProduct(d);
    // The validator may clean up the name, so check for duplicates again.
    const dupAfter = v ? isDuplicate(v.slug, existing) : null;
    const keyAfter = v ? productKey(`${v.brand} ${v.model}`) : '';
    // Skip superseded shoes (Rebel v2 when v5 is on the site or in this batch).
    const batchVersions = validated.filter(x => x.v.table === 'shoes').flatMap(x => {
      const mv = modelVersion(`${x.v.brand} ${x.v.model}`);
      return mv ? [[mv.line, mv.version, x.v.slug] as [string, number, string]] : [];
    });
    const newer = v?.table === 'shoes'
      ? newerVersion(`${v.brand} ${v.model}`, [...existing.shoeVersions, ...batchVersions])
      : null;
    if (v && (dupAfter || validated.some(x => productKey(`${x.v.brand} ${x.v.model}`) === keyAfter))) {
      run.deduplicated++;
      console.log(`✗ duplicate (${dupAfter ?? 'already in this batch'})`);
    } else if (v && newer) {
      run.deduplicated++;
      console.log(`✗ older model (newer version: ${newer})`);
    } else if (v && v.confidence >= minConfidence) {
      run.validated++;
      validated.push({ v, discovery: d });
      console.log(`✓ ${v.table} (${(v.confidence * 100).toFixed(0)}%)`);
    } else {
      console.log(v ? `✗ low confidence (${(v.confidence * 100).toFixed(0)}%)` : '✗ not a real product');
    }
  }
  console.log(`   ${run.validated} validated, ${run.failed} rejected\n`);

  // ── Phase 4: Spec Extraction ───────────────────────────────────
  console.log('── Phase 4: Spec Extraction ──');
  const pendingReview: any[] = [];
  const withSpecs: Array<{ v: ValidatedProduct; discovery: RawDiscovery; specs: ExtractedSpecs }> = [];

  for (const { v, discovery } of validated) {
    if (run.inserted + withSpecs.length >= limit) break; // Stop at limit
    process.stdout.write(`   ${v.brand} ${v.model} ... `);
    await sleep(DELAY);
    const specs = await extractSpecs(v);
    if (specs && specs.our_rating === null) {
      console.log('⚠ no rating in reply — queued for review');
      pendingReview.push({ v, discovery, specs, reason: 'no rating' });
    } else if (specs && meetsMinSpecs(specs, v.table)) {
      run.specs_extracted++;
      withSpecs.push({ v, discovery, specs });
      console.log(`✓ ${(specs.spec_confidence * 100).toFixed(0)}% spec coverage · rating ${specs.our_rating}/10`);
    } else if (specs) {
      console.log(`⚠ low spec coverage (${(specs.spec_confidence * 100).toFixed(0)}%) — queued for review`);
      pendingReview.push({ v, discovery, specs, reason: 'low spec coverage' });
    } else {
      run.failed++;
      console.log('✗ extraction failed');
    }
  }
  console.log(`   ${run.specs_extracted} with specs\n`);
  if (validated.length > 0 && withSpecs.length === 0 && pendingReview.length === 0) {
    // Every extraction failed: that's a bug or an API problem, not a quiet day.
    throw new Error(`spec extraction failed for all ${validated.length} validated products — see warnings above`);
  }

  // ── Phase 5: Amazon Enrichment ─────────────────────────────────
  console.log('── Phase 5: Amazon Enrichment ──');
  const enriched: Array<{ v: ValidatedProduct; specs: ExtractedSpecs; imageUrl: string; amazonUrl: string }> = [];

  for (const { v, specs } of withSpecs) {
    process.stdout.write(`   ${v.brand} ${v.model} ... `);
    await sleep(DELAY);
    const result = await enrichWithAmazon(v.brand, v.model);
    if (result && result.asin) {
      run.enriched++;
      enriched.push({ v, specs, imageUrl: result.imageUrl, amazonUrl: result.amazonUrl });
      console.log(`✓ ${result.asin}`);
    } else {
      // Still proceed without a link: review pages fall back to an Amazon
      // search, and relink-amazon.ts picks it up once a listing is in stock.
      enriched.push({ v, specs, imageUrl: '', amazonUrl: '' });
      console.log('⚠ no in-stock Amazon listing');
    }
  }
  console.log(`   ${run.enriched} enriched\n`);

  // ── Phase 6: Insert + Generate ─────────────────────────────────
  console.log(`── Phase 6: ${dryRun ? 'Dry Run (no writes)' : 'Insertion + Review Generation'} ──`);

  for (const { v, specs, imageUrl, amazonUrl } of enriched) {
    if (run.inserted >= limit) break; // Hit the insertion limit
    const label = `${v.brand} ${v.model}`;
    process.stdout.write(`   ${label} ... `);

    if (dryRun) {
      console.log(`would insert as ${v.table}/${v.slug} · rating ${specs.our_rating}/10`);
      run.inserted++;
      run.products.push({ slug: v.slug, table: v.table, brand: v.brand, model: v.model, source: 'discovery' });
      continue;
    }

    try {
      const productId = await insertProduct(v.table, v, specs, imageUrl, amazonUrl);
      if (!productId) { run.failed++; console.log('✗ insert failed'); continue; }

      console.log('generating review...');
      await sleep(DELAY);

      const review = await generateReviewForProduct(v.table, productId, v.brand, v.model, specs);
      const now = new Date().toISOString();
      await supabase.from(v.table).update({
        review_content: review,
        review_generated_at: now,
        ai_drafted_at: now,
      }).eq('id', productId);

      // Changelog
      await supabase.from('changelog').insert({
        kind: 'add',
        product_table: v.table,
        product_id: productId,
        summary: `Auto-discovered: ${label} (confidence: ${(v.confidence * 100).toFixed(0)}%)`,
        actor: 'script/discover-products',
      });

      run.inserted++;
      run.products.push({ slug: v.slug, table: v.table, brand: v.brand, model: v.model, source: 'discovery' });
      console.log('✓ done');
    } catch (err: any) {
      run.failed++;
      console.log(`✗ ${err.message}`);
    }
  }

  // ── Summary ────────────────────────────────────────────────────
  const elapsed = ((Date.now() - startTime) / 1000 / 60).toFixed(1);

  // Write pending review file if anything queued
  if (pendingReview.length > 0) {
    const dir = path.resolve('data');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'pending-review.json'), JSON.stringify(pendingReview.map(p => ({
      brand: p.v.brand,
      model: p.v.model,
      table: p.v.table,
      slug: p.v.slug,
      confidence: p.v.confidence,
      specCoverage: p.specs?.spec_confidence,
      reason: p.reason,
    })), null, 2));
  }

  console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
  console.log(`   Done in ${elapsed} min`);
  console.log(`   Discovered: ${run.discovered}`);
  console.log(`   Duplicates: ${run.deduplicated}`);
  console.log(`   Validated: ${run.validated}`);
  console.log(`   Specs extracted: ${run.specs_extracted}`);
  console.log(`   Amazon enriched: ${run.enriched}`);
  console.log(`   Inserted: ${run.inserted}`);
  console.log(`   Failed: ${run.failed}`);
  if (pendingReview.length > 0) {
    console.log(`   Pending review: ${pendingReview.length} → data/pending-review.json`);
  }
  if (run.products.length > 0) {
    console.log(`\n   New products:`);
    for (const p of run.products) {
      console.log(`   · ${p.brand} ${p.model} (${p.table}/${p.slug})`);
    }
  }
  console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`);
}

// Run only when executed directly, so the parsers above can be imported
// and checked against saved pages without touching the database.
if (/discover-products\.ts$/.test(process.argv[1] ?? '')) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
