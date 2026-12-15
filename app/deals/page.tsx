// app/deals/page.tsx
// Running gear on sale today, from the daily Amazon AU price fetch. Rebuilt
// every 5 minutes so the list follows each morning's prices.

import type { Metadata } from 'next';
import Image from 'next/image';
import Link from 'next/link';
import CategoryHeader from '@/components/category-header';
import PriceSparkline from '@/components/price-sparkline';
import { findDeals, getAllProductPrices, productPath, type ProductPrice } from '@/lib/price-data';

export const revalidate = 300;

const TITLE = 'Running Gear Deals Today — Shoes, Vests & Gels on Sale (AU)';
const DESCRIPTION =
  'Running shoes, hydration vests and energy gels on sale on Amazon AU today, checked daily against each product’s 90-day price history.';

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: '/deals' },
  openGraph: { title: TITLE, description: DESCRIPTION, url: '/deals', type: 'website' },
  twitter: { card: 'summary', title: TITLE, description: DESCRIPTION },
};

const KIND_LABEL: Record<ProductPrice['kind'], string> = { shoe: 'shoes', vest: 'vests', gel: 'fuel' };

function sparkline(p: ProductPrice) {
  const daily = new Map<string, number>();
  for (const h of p.price_history) {
    const prev = daily.get(h.observed_on);
    if (prev == null || h.price_usd < prev) daily.set(h.observed_on, h.price_usd);
  }
  return [...daily.entries()].sort(([a], [b]) => a.localeCompare(b)).slice(-30).map(([d, v]) => ({ d, v }));
}

export default async function DealsPage() {
  const products = await getAllProductPrices();
  const deals = findDeals(products);
  const lows = deals.filter((d) => d.low_90d).length;
  const updated = products
    .map((p) => p.last_checked)
    .filter((x): x is string => !!x)
    .sort()
    .at(-1);

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: 'Running gear deals today',
    itemListElement: deals.slice(0, 20).map((d, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      url: `https://runninggeardb.com${productPath(d.product.kind, d.product.slug)}`,
      name: `${d.product.brand} ${d.product.model}`,
    })),
  };

  return (
    <div className="bg-sand text-carbon">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }} />
      <CategoryHeader
        slug="/deals"
        title="deals"
        total={deals.length}
        description="Running gear on sale on Amazon AU right now. Every price is checked daily and compared with its own 90-day high and RRP."
        metadata={[
          { k: 'on sale', v: `${deals.length} products`, good: deals.length > 0 },
          { k: '90-day lows', v: `${lows}` },
          { k: 'minimum saving', v: '10%' },
          { k: 'updated', v: updated ? new Date(updated).toLocaleDateString('en-AU', { day: 'numeric', month: 'short' }) : 'daily' },
        ]}
      />

      <section className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
        {deals.length === 0 ? (
          <p className="font-mono text-[13px] text-ink-50">
            Nothing is 10% or more below its usual price today. Prices are checked every morning, so check back tomorrow, or browse{' '}
            <Link href="/prices" className="text-rust">all prices</Link>.
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {deals.map((d) => {
              const p = d.product;
              return (
                <Link
                  key={`${p.kind}:${p.id}`}
                  href={productPath(p.kind, p.slug)}
                  className="flex gap-3 rounded border border-rule bg-paper p-3 no-underline hover:bg-sand-deep/30"
                >
                  <div className="relative h-20 w-20 shrink-0 overflow-hidden rounded-[2px] bg-sand-deep">
                    {p.image_url && <Image src={p.image_url} alt={`${p.brand} ${p.model}`} fill className="object-cover" sizes="80px" />}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="font-mono text-[10px] uppercase tracking-[0.12em] text-ink-50">
                      {p.brand} · {KIND_LABEL[p.kind]}
                    </div>
                    <div className="truncate font-display text-[16px] font-medium tracking-[-0.015em]">{p.model}</div>
                    <div className="mt-1 flex items-baseline gap-2 font-mono">
                      <span className="text-[15px] font-semibold">A${p.current_price}</span>
                      <span className="text-[11.5px] text-ink-50 line-through">A${d.was}</span>
                      <span className="ml-auto text-[12px] font-semibold text-moss">−{d.pct_off}%</span>
                    </div>
                    <div className="mt-1 flex items-center justify-between">
                      <span className="font-mono text-[10px] uppercase tracking-[0.1em] text-rust">
                        {d.low_90d ? '90-day low' : ''}
                      </span>
                      <PriceSparkline points={sparkline(p)} />
                    </div>
                  </div>
                </Link>
              );
            })}
          </div>
        )}
        <p className="mt-6 font-mono text-[10.5px] uppercase leading-[1.6] tracking-[0.1em] text-ink-50">
          Prices from Amazon AU, checked daily. RunningGearDB earns a commission on qualifying purchases.
        </p>
      </section>
    </div>
  );
}
