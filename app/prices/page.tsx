import { Metadata } from 'next';
import CategoryHeader from '@/components/category-header';
import PriceTable from './price-table';
import { getAllProductPrices } from '@/lib/price-data';

// Refresh within 5 minutes of the daily price fetch (matches the homepage).
export const revalidate = 300;

export const metadata: Metadata = {
  title: 'Price Tracker — RunningGearDB',
  description: 'Track prices across all running gear. See discounts, 90-day lows, and price history.',
};

export default async function PricesPage() {
  const allPrices = await getAllProductPrices();

  const withPrices = allPrices.filter((p) => p.current_price != null);
  // Average saving across products that are actually below RRP.
  const onSale = withPrices.filter((p) => (p.discount_pct ?? 0) > 0);
  const avgDiscount = onSale.length > 0
    ? Math.round(onSale.reduce((s, p) => s + (p.discount_pct ?? 0), 0) / onSale.length)
    : 0;

  return (
    <div className="bg-sand text-carbon">
      <CategoryHeader
        slug="/prices"
        title="prices"
        total={withPrices.length}
        description="Current prices, discounts, and 90-day trends across all tracked retailers."
        metadata={[
          { k: 'tracked', v: `${withPrices.length} products`, good: true },
          { k: 'on sale', v: onSale.length > 0 ? `${onSale.length} · avg ${avgDiscount}% off RRP` : 'none today' },
          { k: 'retailers', v: 'amazon · rei · running-warehouse' },
          { k: 'updated', v: 'daily' },
        ]}
      />
      <section className="mx-auto max-w-7xl px-8 py-8">
        <PriceTable products={allPrices} />
      </section>
    </div>
  );
}
