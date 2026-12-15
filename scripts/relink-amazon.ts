// scripts/relink-amazon.ts
// Finds a current, in-stock Amazon AU listing for products whose link is
// dead (the price fetch marked it "unavailable"), missing, or (with --audit)
// pointing at the wrong item, and updates the product and its price row.
//
// Run: npx tsx scripts/relink-amazon.ts [--limit 15] [--audit] [--dry-run]
//   --audit   also open every current listing and relink ones whose title
//             doesn't match the product (wrong version, hiking shoe, ...)
// Cron: .github/workflows/daily-catalogue.yml, before the price fetch.

import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import {
  asinFromUrl, extractTitle, fetchAmazonPage, findInStockListing, sleep, titleMatches,
} from './amazon-page';

dotenv.config({ path: '.env.local' });

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  { auth: { persistSession: false } },
);

const DELAY_MS = 2000;

type Table = 'shoes' | 'vests' | 'gels';

interface Product {
  table: Table;
  id: string;
  brand: string;
  model: string;
  amazonUrl: string | null;
  imageUrl: string | null;
  msrp: number | null; // shoes and vests only; fuel RRPs are per serving
}

function arg(name: string, fallback: number): number {
  const i = process.argv.indexOf(name);
  return i >= 0 ? parseInt(process.argv[i + 1], 10) || fallback : fallback;
}

async function loadProducts(): Promise<Product[]> {
  const [shoes, vests, gels] = await Promise.all([
    supabase.from('shoes').select('id, brand, model, amazon_url, image_url, price_usd').eq('published', true),
    supabase.from('vests').select('id, brand, model, amazon_url, image_url, price_usd').eq('published', true),
    supabase.from('gels').select('id, brand, product, amazon_url, image_url').eq('published', true),
  ]);
  for (const [t, r] of [['shoes', shoes], ['vests', vests], ['gels', gels]] as const) {
    if (r.error) throw new Error(`could not load ${t}: ${r.error.message}`);
  }
  const out: Product[] = [];
  for (const r of shoes.data ?? []) out.push({ table: 'shoes', id: r.id, brand: r.brand, model: r.model, amazonUrl: r.amazon_url, imageUrl: r.image_url, msrp: Number(r.price_usd) || null });
  for (const r of vests.data ?? []) out.push({ table: 'vests', id: r.id, brand: r.brand, model: r.model, amazonUrl: r.amazon_url, imageUrl: r.image_url, msrp: Number(r.price_usd) || null });
  for (const r of gels.data ?? []) out.push({ table: 'gels', id: r.id, brand: r.brand, model: r.product, amazonUrl: r.amazon_url, imageUrl: r.image_url, msrp: null });
  return out;
}

async function main() {
  const limit = arg('--limit', 15);
  const audit = process.argv.includes('--audit');
  const dryRun = process.argv.includes('--dry-run');

  const products = await loadProducts();
  const { data: rows, error } = await supabase
    .from('retailer_prices')
    .select('id, product_table, product_id, stock_label')
    .eq('retailer', 'amazon');
  if (error) throw new Error(`could not load retailer_prices: ${error.message}`);
  const rowByProduct = new Map((rows ?? []).map((r) => [`${r.product_table}:${r.product_id}`, r]));

  // 1. Products with no product link, or whose listing was found unavailable.
  const reasons = new Map<string, string>();
  for (const p of products) {
    const key = `${p.table}:${p.id}`;
    if (!asinFromUrl(p.amazonUrl)) reasons.set(key, 'no product link');
    else if (rowByProduct.get(key)?.stock_label === 'unavailable') reasons.set(key, 'listing unavailable');
  }

  // 2. With --audit, listings whose title is for a different item.
  if (audit) {
    for (const p of products) {
      const key = `${p.table}:${p.id}`;
      if (reasons.has(key) || !asinFromUrl(p.amazonUrl)) continue;
      await sleep(DELAY_MS);
      const page = await fetchAmazonPage(p.amazonUrl!);
      if (page.status !== 'ok') continue;
      const title = extractTitle(page.html);
      if (title && !titleMatches(title, p.brand, p.model)) {
        reasons.set(key, `wrong item: "${title.slice(0, 70)}"`);
      }
    }
  }

  const todo = products.filter((p) => reasons.has(`${p.table}:${p.id}`));
  console.log(`[relink] ${todo.length} products need a new Amazon link (doing up to ${limit})${dryRun ? ' — DRY RUN' : ''}\n`);

  let relinked = 0;
  let notFound = 0;
  for (const p of todo.slice(0, limit)) {
    const key = `${p.table}:${p.id}`;
    const name = `${p.brand} ${p.model}`;
    await sleep(DELAY_MS);
    const current = asinFromUrl(p.amazonUrl);
    const listing = await findInStockListing(p.brand, p.model, {
      delayMs: DELAY_MS,
      skipAsins: current ? [current] : [],
      // RRPs may be USD while Amazon AU is AUD, so allow generous headroom.
      maxPrice: p.msrp ? p.msrp * 2.5 : undefined,
    });
    if (!listing) {
      notFound++;
      console.log(`   – ${name} (${reasons.get(key)}): no in-stock listing found`);
      continue;
    }
    console.log(`   ✓ ${name} (${reasons.get(key)}) → ${listing.asin} A$${listing.price_aud} "${listing.title.slice(0, 60)}"`);
    if (dryRun) { relinked++; continue; }

    const productUpdate: Record<string, string> = { amazon_url: listing.url };
    if (!p.imageUrl && listing.imageUrl) productUpdate.image_url = listing.imageUrl;
    const { error: upErr } = await supabase.from(p.table).update(productUpdate).eq('id', p.id);
    if (upErr) { console.warn(`   ! ${name}: product update failed: ${upErr.message}`); continue; }

    const live = {
      url: listing.url,
      price_usd: listing.price_aud,
      in_stock: true,
      stock_label: 'in stock',
      checked_at: new Date().toISOString(),
    };
    const existing = rowByProduct.get(key);
    const { error: rowErr } = existing
      ? await supabase.from('retailer_prices').update(live).eq('id', existing.id)
      : await supabase.from('retailer_prices').insert({ product_table: p.table, product_id: p.id, retailer: 'amazon', ...live });
    if (rowErr) console.warn(`   ! ${name}: price row update failed: ${rowErr.message}`);

    await supabase.from('changelog').insert({
      kind: 'update',
      product_table: p.table,
      product_id: p.id,
      summary: `${name}: now linked to an in-stock Amazon listing at A$${listing.price_aud.toFixed(0)}`,
      actor: 'cron/relink-amazon',
    });
    relinked++;
  }

  console.log(`\n[relink] relinked ${relinked}, no listing found ${notFound}, left for later ${Math.max(0, todo.length - limit)}`);
}

main().catch((e) => {
  console.error('[relink] fatal:', e);
  process.exit(1);
});
