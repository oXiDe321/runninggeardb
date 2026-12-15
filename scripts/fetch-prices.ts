// scripts/fetch-prices.ts
// Daily cron — fetches live Amazon AU prices for every product with an amazon_url.
// Updates retailer_prices (for the "best price" widget) and inserts into
// price_history (for the 90-day sparkline).
//
// Run: npx tsx scripts/fetch-prices.ts
// Cron: .github/workflows/fetch-prices.yml (self-hosted runner, so Amazon AU
// sees a residential IP). Exits non-zero when most scrapes fail, so a broken
// run shows up as a failed workflow instead of a silent "success".

import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';

dotenv.config({ path: '.env.local' });

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

const DELAY_MS = 2000; // polite delay between Amazon requests
const TIMEOUT_MS = 12000;

// A price read from the buy box may move this much (as a fraction of the old
// price) before we treat it as a misread. Sales of 50%+ are rare; bigger
// jumps are almost always the wrong number on the page.
const MAX_CHANGE_BUYBOX = 0.6;
// A price from the fallback (first price anywhere on the page) is much less
// reliable, so only small moves are accepted from it.
const MAX_CHANGE_FALLBACK = 0.25;
// Fail the run when more than this share of products couldn't be priced.
const MAX_FAILURE_RATE = 0.5;

// ── Amazon AU price scraper ──────────────────────────────────────

function cleanPrice(raw: string): number | null {
  const n = parseFloat(raw.replace(/,/g, ''));
  return n > 0 ? n : null;
}

type ScrapeResult =
  | { status: 'ok'; price_aud: number; in_stock: boolean; source: 'buybox' | 'fallback' }
  | { status: 'unavailable' }
  | { status: 'blocked' }
  | { status: 'no-price' }
  | { status: 'error'; reason: string };

// Containers Amazon uses for the price the customer actually pays, most
// specific first. The first a-offscreen span after one of these is the
// buy-box price, not a Subscribe & Save, list ("RRP") or installment amount.
const BUYBOX_MARKERS = [
  'priceToPay',
  'apexPriceToPay',
  'id="corePriceDisplay_desktop_feature_div"',
  'id="corePrice_desktop"',
  'id="corePrice_feature_div"',
];

const OFFSCREEN_PRICE = /<span class="a-offscreen"[^>]*>\s*(?:A?\$)?\s*([\d,.]+)\s*<\/span>/i;
const OFFSCREEN_PRICE_ALL = new RegExp(OFFSCREEN_PRICE.source, 'gi');

function isPlausible(p: number | null): p is number {
  return p !== null && p >= 10 && p <= 5000;
}

/** Returns the price from the buy box, or null if no buy box price is found. */
export function extractBuyBoxPrice(html: string): number | null {
  for (const marker of BUYBOX_MARKERS) {
    const at = html.indexOf(marker);
    if (at === -1) continue;
    // Only look a short way past the marker so we don't drift into
    // another section of the page.
    const m = OFFSCREEN_PRICE.exec(html.slice(at, at + 4000));
    const p = m ? cleanPrice(m[1]) : null;
    if (isPlausible(p)) return p;
  }
  return null;
}

/** First plausible a-offscreen price anywhere on the page. */
export function extractFallbackPrice(html: string): number | null {
  for (const m of html.matchAll(OFFSCREEN_PRICE_ALL)) {
    const p = cleanPrice(m[1]);
    if (isPlausible(p)) return p;
  }
  return null;
}

/**
 * True when the listing itself says it can't be bought ("Currently
 * unavailable", "Temporarily out of stock"). Only the availability and
 * out-of-stock blocks are checked, because the same words appear in
 * carousels for other products.
 */
export function isUnavailable(html: string): boolean {
  if (/id="outOfStock"/.test(html)) return true;
  const at = html.indexOf('id="availability"');
  if (at === -1) return false;
  return /currently unavailable|temporarily out of stock|out of stock/i.test(html.slice(at, at + 1500));
}

export function isBlockedPage(html: string): boolean {
  return /captcha|Type the characters you see|api-services-support@amazon\.com|To discuss automated access/i.test(html);
}

/**
 * Fetch an Amazon AU product page and extract its buy-box price (AUD).
 */
async function scrapeAmazonPrice(url: string): Promise<ScrapeResult> {
  let html: string;
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'en-AU,en;q=0.9',
        'Accept': 'text/html,application/xhtml+xml',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 503 || res.status === 429) return { status: 'blocked' };
    if (!res.ok) return { status: 'error', reason: `HTTP ${res.status}` };
    html = await res.text();
  } catch (e) {
    return { status: 'error', reason: e instanceof Error ? e.message : String(e) };
  }

  // An unavailable listing has no buy box. Any price on the page then
  // belongs to a sponsored or "similar items" product, so don't take one.
  if (isUnavailable(html)) return { status: 'unavailable' };

  const buybox = extractBuyBoxPrice(html);
  const price = buybox ?? extractFallbackPrice(html);
  if (price === null) return { status: isBlockedPage(html) ? 'blocked' : 'no-price' };

  return {
    status: 'ok',
    price_aud: price,
    in_stock: true,
    source: buybox !== null ? 'buybox' : 'fallback',
  };
}

// ── Main ──────────────────────────────────────────────────────────

function sleep(ms: number) {
  return new Promise(r => setTimeout(r, ms));
}

async function main() {
  const start = Date.now();
  console.log('[prices] fetching Amazon AU prices...\n');

  // Build a name map for changelog summaries
  const [shoesRes, vestsRes, gelsRes] = await Promise.all([
    supabase.from('shoes').select('id, brand, model'),
    supabase.from('vests').select('id, brand, model'),
    supabase.from('gels').select('id, brand, product'),
  ]);
  const nameMap = new Map<string, string>();
  for (const r of shoesRes.data ?? []) nameMap.set(`shoes:${r.id}`, `${r.brand} ${r.model}`);
  for (const r of vestsRes.data ?? []) nameMap.set(`vests:${r.id}`, `${r.brand} ${r.model}`);
  for (const r of gelsRes.data ?? []) nameMap.set(`gels:${r.id}`, `${r.brand} ${r.product}`);
  const nameOf = (table: string, id: string) => nameMap.get(`${table}:${id}`) ?? 'unknown';

  // Get all products with Amazon URLs
  const { data: products, error: productsErr } = await supabase
    .from('retailer_prices')
    .select('id, product_table, product_id, retailer, url, price_usd, in_stock')
    .eq('retailer', 'amazon')
    .order('product_table');

  if (productsErr) {
    throw new Error(`could not load retailer_prices: ${productsErr.message}`);
  }
  if (!products || products.length === 0) {
    console.log('[prices] no products with Amazon URLs found.');
    return;
  }

  console.log(`[prices] ${products.length} products to check\n`);

  const today = new Date().toISOString().slice(0, 10);
  let updated = 0;
  let unchanged = 0;
  let failed = 0;
  let blocked = 0;
  let unavailable = 0;
  let suspect = 0;
  let priceChanges = 0;

  for (let i = 0; i < products.length; i++) {
    const row = products[i];
    const pct = Math.round((i / products.length) * 100);
    const name = nameOf(row.product_table, row.product_id);

    if (i > 0 && i % 20 === 0) {
      console.log(`   ... ${i}/${products.length} (${pct}%) updated=${updated} failed=${failed} blocked=${blocked} suspect=${suspect}`);
    }

    const result = await scrapeAmazonPrice(row.url);
    await sleep(DELAY_MS);

    if (result.status === 'blocked') {
      blocked++;
      continue;
    }
    if (result.status === 'unavailable') {
      // Keep the last known price, but stop advertising it as buyable.
      unavailable++;
      const { error: stockErr } = await supabase
        .from('retailer_prices')
        .update({ in_stock: false, stock_label: 'unavailable', checked_at: new Date().toISOString() })
        .eq('id', row.id);
      if (stockErr) {
        failed++;
        console.warn(`   ! ${name}: stock update failed: ${stockErr.message}`);
        continue;
      }
      if (row.in_stock) {
        const { error: logErr } = await supabase.from('changelog').insert({
          kind: 'price',
          product_table: row.product_table,
          product_id: row.product_id,
          summary: `${name}: amazon now unavailable`,
          actor: 'cron/fetch-prices',
        });
        if (logErr) console.warn(`   ! ${name}: changelog insert failed: ${logErr.message}`);
      }
      continue;
    }
    if (result.status !== 'ok') {
      failed++;
      console.warn(`   ! ${name}: ${result.status === 'error' ? result.reason : 'no price on page'}`);
      continue;
    }

    const oldPrice = Number(row.price_usd);

    // Reject implausible jumps: they are almost always a misread (a bundle,
    // a different size, a list price) rather than a real price change.
    if (oldPrice > 0) {
      const change = Math.abs(result.price_aud - oldPrice) / oldPrice;
      const limit = result.source === 'buybox' ? MAX_CHANGE_BUYBOX : MAX_CHANGE_FALLBACK;
      if (change > limit) {
        suspect++;
        console.warn(
          `   ? ${name}: ignoring A$${oldPrice.toFixed(0)} → A$${result.price_aud.toFixed(0)} ` +
          `(${Math.round(change * 100)}% via ${result.source}, limit ${Math.round(limit * 100)}%)`
        );
        continue;
      }
    }

    // Update retailer_prices live row
    const { error: updateErr } = await supabase
      .from('retailer_prices')
      .update({
        price_usd: result.price_aud,
        in_stock: result.in_stock,
        stock_label: result.in_stock ? 'in stock' : 'out',
        checked_at: new Date().toISOString(),
      })
      .eq('id', row.id);

    if (updateErr) {
      failed++;
      console.warn(`   ! ${name}: update failed: ${updateErr.message}`);
      continue;
    }

    // Insert price history point
    const { error: historyErr } = await supabase
      .from('price_history')
      .upsert(
        {
          product_table: row.product_table,
          product_id: row.product_id,
          retailer: 'amazon',
          price_usd: result.price_aud,
          observed_on: today,
        },
        { onConflict: 'product_table,product_id,retailer,observed_on' }
      );
    if (historyErr) console.warn(`   ! ${name}: price_history upsert failed: ${historyErr.message}`);

    // Log significant price changes to changelog
    if (oldPrice > 0 && Math.abs(result.price_aud - oldPrice) > 1) {
      priceChanges++;
      const { error: logErr } = await supabase.from('changelog').insert({
        kind: 'price',
        product_table: row.product_table,
        product_id: row.product_id,
        summary: `${name}: amazon A$${oldPrice.toFixed(0)} → A$${result.price_aud.toFixed(0)}`,
        actor: 'cron/fetch-prices',
      });
      if (logErr) console.warn(`   ! ${name}: changelog insert failed: ${logErr.message}`);
    }

    if (oldPrice > 0 && Math.abs(result.price_aud - oldPrice) < 1) {
      unchanged++;
    } else {
      updated++;
    }
  }

  const elapsed = ((Date.now() - start) / 1000).toFixed(0);
  console.log(`\n[prices] done in ${elapsed}s`);
  console.log(`  updated: ${updated}`);
  console.log(`  unchanged: ${unchanged}`);
  console.log(`  failed: ${failed}`);
  console.log(`  unavailable on Amazon: ${unavailable}`);
  console.log(`  blocked by Amazon: ${blocked}`);
  console.log(`  suspect (ignored): ${suspect}`);
  console.log(`  price changes logged: ${priceChanges}`);

  const notPriced = failed + blocked + suspect;
  if (notPriced / products.length > MAX_FAILURE_RATE) {
    throw new Error(
      `${notPriced}/${products.length} products not priced ` +
      `(${blocked} blocked, ${failed} failed, ${suspect} suspect)` +
      (blocked > failed ? ' — Amazon is likely blocking the runner IP' : '')
    );
  }
}

// Only run when executed directly, so the extractors can be imported in checks.
if (process.argv[1]?.endsWith('fetch-prices.ts')) {
  main().catch((e) => {
    console.error('[prices] fatal:', e);
    process.exit(1);
  });
}
