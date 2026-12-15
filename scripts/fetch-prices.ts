// scripts/fetch-prices.ts
// Daily cron — fetches live Amazon AU prices for every published product with an amazon_url.
// Updates or creates its retailer_prices row (for the "best price" widget) and inserts into
// price_history (for the 90-day sparkline).
//
// Run: npx tsx scripts/fetch-prices.ts
// Cron: .github/workflows/fetch-prices.yml (self-hosted runner, so Amazon AU
// sees a residential IP). Exits non-zero when most scrapes fail, so a broken
// run shows up as a failed workflow instead of a silent "success".

import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import {
  extractBuyBoxPrice,
  extractFallbackPrice,
  fetchAmazonPage,
  findAvailableListing,
  isUnavailablePage,
  sleep,
} from './lib/amazon';

export { extractBuyBoxPrice, extractFallbackPrice, isUnavailablePage };

dotenv.config({ path: '.env.local' });

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

const DELAY_MS = 2000; // polite delay between Amazon requests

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

type ScrapeResult =
  | { status: 'ok'; price_aud: number; in_stock: boolean; source: 'buybox' | 'fallback' }
  | { status: 'blocked' }
  | { status: 'no-price' }
  | { status: 'unavailable' }
  | { status: 'error'; reason: string };

/**
 * Fetch an Amazon AU product page and extract its buy-box price (AUD).
 */
async function scrapeAmazonPrice(url: string): Promise<ScrapeResult> {
  const page = await fetchAmazonPage(url);
  if (page.status !== 'ok') return page;
  const html = page.html;

  const buybox = extractBuyBoxPrice(html);
  // A listing with no buy box that Amazon marks as unavailable has nothing
  // to sell: any other price on the page belongs to a sponsored or
  // "similar items" product, so don't fall back to it.
  if (buybox === null && isUnavailablePage(html)) return { status: 'unavailable' };
  const price = buybox ?? extractFallbackPrice(html);
  if (price === null) return { status: 'no-price' };

  const outOfStock = /currently unavailable|out of stock|temporarily out/i.test(html);
  const inStock = /In Stock|Add to Cart|Buy Now/i.test(html);

  return {
    status: 'ok',
    price_aud: price,
    in_stock: inStock || !outOfStock,
    source: buybox !== null ? 'buybox' : 'fallback',
  };
}

function asinOf(url: string): string | null {
  return url.match(/\/dp\/(B0[A-Z0-9]{8})/)?.[1] ?? null;
}

// ── Main ──────────────────────────────────────────────────────────

type ProductTable = 'shoes' | 'vests' | 'gels';

interface Product {
  table: ProductTable;
  id: string;
  name: string;
  brand: string;
  model: string;
  amazonUrl: string;
  msrp: number | null; // product's listed price, used as a baseline for new rows
}

interface PriceRow {
  id: string;
  product_table: string;
  product_id: string;
  price_usd: number | null;
}

/** Published products that have an Amazon AU link. */
async function loadProducts(): Promise<Product[]> {
  const [shoesRes, vestsRes, gelsRes] = await Promise.all([
    supabase.from('shoes').select('id, brand, model, amazon_url, price_usd').eq('published', true).not('amazon_url', 'is', null),
    supabase.from('vests').select('id, brand, model, amazon_url, price_usd').eq('published', true).not('amazon_url', 'is', null),
    supabase.from('gels').select('id, brand, product, amazon_url').eq('published', true).not('amazon_url', 'is', null),
  ]);
  for (const [t, r] of [['shoes', shoesRes], ['vests', vestsRes], ['gels', gelsRes]] as const) {
    if (r.error) throw new Error(`could not load ${t}: ${r.error.message}`);
  }

  const products: Product[] = [];
  for (const r of shoesRes.data ?? []) {
    products.push({ table: 'shoes', id: r.id, name: `${r.brand} ${r.model}`, brand: r.brand, model: r.model, amazonUrl: r.amazon_url, msrp: Number(r.price_usd) || null });
  }
  for (const r of vestsRes.data ?? []) {
    products.push({ table: 'vests', id: r.id, name: `${r.brand} ${r.model}`, brand: r.brand, model: r.model, amazonUrl: r.amazon_url, msrp: Number(r.price_usd) || null });
  }
  for (const r of gelsRes.data ?? []) {
    // Gels store a per-serving price, which can't be compared with a pack price.
    products.push({ table: 'gels', id: r.id, name: `${r.brand} ${r.product}`, brand: r.brand, model: r.product, amazonUrl: r.amazon_url, msrp: null });
  }
  return products;
}

async function main() {
  const start = Date.now();
  console.log('[prices] fetching Amazon AU prices...\n');

  // Drive the run from the product tables, not from retailer_prices: rows in
  // retailer_prices can point at product ids that no longer exist (e.g. after
  // a reseed), and then the prices never show up on the site.
  const products = await loadProducts();
  if (products.length === 0) {
    console.log('[prices] no published products with Amazon URLs found.');
    return;
  }

  const { data: priceRows, error: priceRowsErr } = await supabase
    .from('retailer_prices')
    .select('id, product_table, product_id, price_usd')
    .eq('retailer', 'amazon');
  if (priceRowsErr) {
    throw new Error(`could not load retailer_prices: ${priceRowsErr.message}`);
  }

  const productKeys = new Set(products.map((p) => `${p.table}:${p.id}`));
  const rowByProduct = new Map<string, PriceRow>();
  let orphans = 0;
  for (const r of (priceRows ?? []) as PriceRow[]) {
    const key = `${r.product_table}:${r.product_id}`;
    if (!productKeys.has(key)) orphans++;
    else if (!rowByProduct.has(key)) rowByProduct.set(key, r);
  }

  console.log(
    `[prices] ${products.length} products to check ` +
    `(${rowByProduct.size} already tracked, ${orphans} old amazon rows match no current product)\n`
  );

  const today = new Date().toISOString().slice(0, 10);
  let updated = 0;
  let added = 0;
  let unchanged = 0;
  let failed = 0;
  let blocked = 0;
  let unavailable = 0;
  let relinked = 0;
  let suspect = 0;
  let priceChanges = 0;

  for (let i = 0; i < products.length; i++) {
    const product = products[i];
    const name = product.name;
    const existing = rowByProduct.get(`${product.table}:${product.id}`);

    if (i > 0 && i % 20 === 0) {
      const pct = Math.round((i / products.length) * 100);
      console.log(`   ... ${i}/${products.length} (${pct}%) updated=${updated} added=${added} relinked=${relinked} unavailable=${unavailable} failed=${failed} blocked=${blocked} suspect=${suspect}`);
    }

    // A product with only an Amazon search link (discovery found no listing
    // yet) has no price to read: go straight to looking for a listing.
    let result: ScrapeResult = { status: 'unavailable' };
    if (asinOf(product.amazonUrl)) {
      result = await scrapeAmazonPrice(product.amazonUrl);
      await sleep(DELAY_MS);
    }

    // The linked listing is often one size or colour that has sold out.
    // Look for a listing of the same product that can be bought, and point
    // the product's Amazon link at it.
    if (result.status === 'unavailable') {
      const current = asinOf(product.amazonUrl);
      const listing = await findAvailableListing(product.brand, product.model, {
        maxCandidates: 4,
        delayMs: DELAY_MS,
        skipAsins: current ? [current] : [],
      });
      await sleep(DELAY_MS);
      if (listing === 'blocked') {
        blocked++;
        continue;
      }
      if (listing) {
        const { error } = await supabase
          .from(product.table)
          .update({ amazon_url: listing.url })
          .eq('id', product.id);
        if (error) {
          console.warn(`   ! ${name}: could not update amazon_url: ${error.message}`);
        } else {
          relinked++;
          console.log(`   ~ ${name}: relinked ${current ?? product.amazonUrl} → ${listing.asin} ("${listing.title.slice(0, 60)}")`);
          product.amazonUrl = listing.url;
          result = { status: 'ok', price_aud: listing.price_aud, in_stock: true, source: 'buybox' };
        }
      }
    }

    if (result.status === 'blocked') {
      blocked++;
      continue;
    }
    if (result.status === 'unavailable') {
      // Keep the last real price, but stop showing it as buyable.
      unavailable++;
      console.warn(`   - ${name}: unavailable on Amazon AU (${product.amazonUrl})`);
      if (existing) {
        const { error } = await supabase
          .from('retailer_prices')
          .update({ in_stock: false, stock_label: 'unavailable', checked_at: new Date().toISOString() })
          .eq('id', existing.id);
        if (error) console.warn(`   ! ${name}: update failed: ${error.message}`);
      }
      continue;
    }
    if (result.status !== 'ok') {
      failed++;
      console.warn(`   ! ${name}: ${result.status === 'error' ? result.reason : 'no price on page'}`);
      continue;
    }

    const oldPrice = existing ? Number(existing.price_usd) : 0;
    // Compare with the last price we stored, or for a product we have never
    // priced, with its listed price.
    const baseline = oldPrice > 0 ? oldPrice : (product.msrp ?? 0);

    // Reject implausible jumps: they are almost always a misread (a bundle,
    // a different size, a list price) rather than a real price change.
    // A product with no baseline at all only takes a buy-box price.
    const limit = result.source === 'buybox' ? MAX_CHANGE_BUYBOX : MAX_CHANGE_FALLBACK;
    const change = baseline > 0 ? Math.abs(result.price_aud - baseline) / baseline : null;
    if ((change !== null && change > limit) || (change === null && result.source !== 'buybox')) {
      suspect++;
      console.warn(
        change === null
          ? `   ? ${name}: ignoring A$${result.price_aud.toFixed(0)} (via ${result.source}, nothing to compare with)`
          : `   ? ${name}: ignoring A$${baseline.toFixed(0)} → A$${result.price_aud.toFixed(0)} ` +
            `(${Math.round(change * 100)}% via ${result.source}, limit ${Math.round(limit * 100)}%)`
      );
      continue;
    }

    const live = {
      url: product.amazonUrl,
      price_usd: result.price_aud,
      in_stock: result.in_stock,
      stock_label: result.in_stock ? 'in stock' : 'out',
      checked_at: new Date().toISOString(),
    };
    const { error: writeErr } = existing
      ? await supabase.from('retailer_prices').update(live).eq('id', existing.id)
      : await supabase.from('retailer_prices').insert({
          product_table: product.table,
          product_id: product.id,
          retailer: 'amazon',
          ...live,
        });

    if (writeErr) {
      failed++;
      console.warn(`   ! ${name}: ${existing ? 'update' : 'insert'} failed: ${writeErr.message}`);
      continue;
    }

    // Insert price history point
    const { error: historyErr } = await supabase
      .from('price_history')
      .upsert(
        {
          product_table: product.table,
          product_id: product.id,
          retailer: 'amazon',
          price_usd: result.price_aud,
          observed_on: today,
        },
        { onConflict: 'product_table,product_id,retailer,observed_on' }
      );
    if (historyErr) console.warn(`   ! ${name}: price_history upsert failed: ${historyErr.message}`);

    if (!existing) {
      added++;
      continue;
    }

    // Log significant price changes to changelog
    if (oldPrice > 0 && Math.abs(result.price_aud - oldPrice) > 1) {
      priceChanges++;
      const { error: logErr } = await supabase.from('changelog').insert({
        kind: 'price',
        product_table: product.table,
        product_id: product.id,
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
  console.log(`  newly tracked: ${added}`);
  console.log(`  unchanged: ${unchanged}`);
  console.log(`  failed: ${failed}`);
  console.log(`  relinked to an in-stock listing: ${relinked}`);
  console.log(`  unavailable on Amazon (marked out of stock): ${unavailable}`);
  console.log(`  blocked by Amazon: ${blocked}`);
  console.log(`  suspect (ignored): ${suspect}`);
  console.log(`  price changes logged: ${priceChanges}`);
  console.log(`  old amazon rows matching no product (left untouched): ${orphans}`);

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
