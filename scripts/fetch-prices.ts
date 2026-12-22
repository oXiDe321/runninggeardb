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
import { asinFromUrl, fetchAmazonPage, readListing, sleep, type ScrapeResult } from './amazon-page';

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
// Rows that were never priced from Amazon hold a seeded price, which for
// older products is the US RRP. A first real buy-box price is accepted
// anywhere in this band around it (A$ is ~1.55x US$, plus sale/markup room).
const SEED_BAND = { min: 0.4, max: 2.4 };

// ── Amazon AU price scraper ──────────────────────────────────────

async function scrapeAmazonPrice(url: string): Promise<ScrapeResult> {
  const page = await fetchAmazonPage(url);
  return page.status === 'ok' ? readListing(page.html) : page;
}

// ── Main ──────────────────────────────────────────────────────────

type ProductTable = 'shoes' | 'vests' | 'gels';

interface Product {
  table: ProductTable;
  id: string;
  name: string;
  amazonUrl: string;
  msrp: number | null; // product's listed price, used as a baseline for new rows
}

interface PriceRow {
  id: string;
  product_table: string;
  product_id: string;
  price_usd: number | null;
  in_stock: boolean | null;
  stock_label: string | null;
}

// A rejected reading is remembered in stock_label as "unconfirmed:<price>".
// The site stops showing that row's old price, and if the next run reads the
// same price again it is accepted: two matching reads are a real change
// (a sale ending), not a misread.
const UNCONFIRMED = 'unconfirmed:';
const CONFIRM_TOLERANCE = 0.05;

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
    products.push({ table: 'shoes', id: r.id, name: `${r.brand} ${r.model}`, amazonUrl: r.amazon_url, msrp: Number(r.price_usd) || null });
  }
  for (const r of vestsRes.data ?? []) {
    products.push({ table: 'vests', id: r.id, name: `${r.brand} ${r.model}`, amazonUrl: r.amazon_url, msrp: Number(r.price_usd) || null });
  }
  for (const r of gelsRes.data ?? []) {
    // Gels store a per-serving price, which can't be compared with a pack price.
    products.push({ table: 'gels', id: r.id, name: `${r.brand} ${r.product}`, amazonUrl: r.amazon_url, msrp: null });
  }
  // Only product pages (/dp/ASIN) can be priced; search links can't.
  return products.filter((p) => asinFromUrl(p.amazonUrl) !== null);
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
    .select('id, product_table, product_id, price_usd, in_stock, stock_label')
    .eq('retailer', 'amazon');
  if (priceRowsErr) {
    throw new Error(`could not load retailer_prices: ${priceRowsErr.message}`);
  }

  // Products that have had at least one real Amazon price.
  const observed = new Set<string>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from('price_history')
      .select('product_table, product_id')
      .eq('retailer', 'amazon')
      .range(from, from + 999);
    if (error) throw new Error(`could not load price_history: ${error.message}`);
    for (const r of data ?? []) observed.add(`${r.product_table}:${r.product_id}`);
    if (!data || data.length < 1000) break;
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
  let suspect = 0;
  let priceChanges = 0;

  for (let i = 0; i < products.length; i++) {
    const product = products[i];
    const name = product.name;
    const existing = rowByProduct.get(`${product.table}:${product.id}`);

    if (i > 0 && i % 20 === 0) {
      const pct = Math.round((i / products.length) * 100);
      console.log(`   ... ${i}/${products.length} (${pct}%) updated=${updated} added=${added} failed=${failed} blocked=${blocked} suspect=${suspect}`);
    }

    const result = await scrapeAmazonPrice(product.amazonUrl);
    await sleep(DELAY_MS);

    if (result.status === 'blocked') {
      blocked++;
      continue;
    }
    if (result.status === 'unavailable') {
      // Keep the last known price, but stop advertising it as buyable.
      // A product we have never priced still gets an out-of-stock row (at its
      // listed price), so review pages stop linking to the dead listing.
      unavailable++;
      const stock = { in_stock: false, stock_label: 'unavailable', checked_at: new Date().toISOString() };
      const { error: stockErr } = existing
        ? await supabase.from('retailer_prices').update(stock).eq('id', existing.id)
        : await supabase.from('retailer_prices').insert({
            product_table: product.table,
            product_id: product.id,
            retailer: 'amazon',
            url: product.amazonUrl,
            price_usd: product.msrp ?? 0,
            ...stock,
          });
      if (stockErr) {
        failed++;
        console.warn(`   ! ${name}: stock update failed: ${stockErr.message}`);
        continue;
      }
      if (existing?.in_stock) {
        const { error: logErr } = await supabase.from('changelog').insert({
          kind: 'price',
          product_table: product.table,
          product_id: product.id,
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

    const oldPrice = existing ? Number(existing.price_usd) : 0;
    // Compare with the last price we stored, or for a product we have never
    // priced, with its listed price.
    const baseline = oldPrice > 0 ? oldPrice : (product.msrp ?? 0);

    // Reject implausible jumps: they are almost always a misread (a bundle,
    // a different size, a list price) rather than a real price change.
    // A product with no baseline at all only takes a buy-box price.
    const limit = result.source === 'buybox' ? MAX_CHANGE_BUYBOX : MAX_CHANGE_FALLBACK;
    const change = baseline > 0 ? Math.abs(result.price_aud - baseline) / baseline : null;
    const neverPriced = !observed.has(`${product.table}:${product.id}`);
    const ratio = baseline > 0 ? result.price_aud / baseline : 0;
    const firstPriceOk = neverPriced && result.source === 'buybox' &&
      ratio >= SEED_BAND.min && ratio <= SEED_BAND.max;
    const pending = existing?.stock_label?.startsWith(UNCONFIRMED)
      ? Number(existing.stock_label.slice(UNCONFIRMED.length))
      : 0;
    const confirmed = pending > 0 && result.source === 'buybox' &&
      Math.abs(result.price_aud - pending) / pending <= CONFIRM_TOLERANCE;
    if (confirmed) {
      console.log(`   ✓ ${name}: A$${result.price_aud.toFixed(0)} read again, accepting it`);
    }
    if (!firstPriceOk && !confirmed && ((change !== null && change > limit) || (change === null && result.source !== 'buybox'))) {
      suspect++;
      if (existing) {
        // Hide the old price on the site until a second reading confirms the new one.
        const { error: holdErr } = await supabase
          .from('retailer_prices')
          .update({ stock_label: `${UNCONFIRMED}${result.price_aud.toFixed(2)}` })
          .eq('id', existing.id);
        if (holdErr) console.warn(`   ! ${name}: could not mark unconfirmed: ${holdErr.message}`);
      }
      console.warn(
        change === null
          ? `   ? ${name}: ignoring A$${result.price_aud.toFixed(0)} (via ${result.source}, nothing to compare with)`
          : `   ? ${name}: ignoring A$${baseline.toFixed(0)} → A$${result.price_aud.toFixed(0)} ` +
            `(${Math.round(change * 100)}% via ${result.source}, limit ${Math.round(limit * 100)}%)`
      );
      continue;
    }

    const live = {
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
          url: product.amazonUrl,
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
    // A first real price replacing a seeded one isn't a price change.
    if (!neverPriced && oldPrice > 0 && Math.abs(result.price_aud - oldPrice) > 1) {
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
  console.log(`  unavailable on Amazon: ${unavailable}`);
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
