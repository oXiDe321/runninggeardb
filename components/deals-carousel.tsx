'use client';
// components/deals-carousel.tsx
// Horizontal, swipeable strip of today's deals for the homepage. Scroll-snap
// does the work on touch; the arrow buttons scroll one card-width on desktop.

import { useRef } from 'react';
import Image from 'next/image';
import Link from 'next/link';

export interface DealCard {
  key: string;
  href: string;
  brand: string;
  model: string;
  kind: string;
  image: string | null;
  price: number;
  was: number;
  pctOff: number;
  low90d: boolean;
}

export default function DealsCarousel({ deals }: { deals: DealCard[] }) {
  const track = useRef<HTMLDivElement>(null);
  const scroll = (dir: 1 | -1) => {
    const el = track.current;
    if (!el) return;
    const card = el.querySelector('a');
    el.scrollBy({ left: dir * ((card?.clientWidth ?? 260) + 12), behavior: 'smooth' });
  };

  return (
    <div className="relative">
      <div className="absolute -top-12 right-0 hidden gap-2 sm:flex">
        {([-1, 1] as const).map((dir) => (
          <button
            key={dir}
            type="button"
            onClick={() => scroll(dir)}
            aria-label={dir < 0 ? 'Previous deals' : 'Next deals'}
            className="h-9 w-9 rounded-[3px] border border-carbon bg-paper font-mono text-[14px] text-carbon hover:bg-carbon hover:text-sand"
          >
            {dir < 0 ? '←' : '→'}
          </button>
        ))}
      </div>

      <div
        ref={track}
        className="-mx-4 flex snap-x snap-mandatory gap-3 overflow-x-auto px-4 pb-2 [scrollbar-width:none] sm:mx-0 sm:px-0 [&::-webkit-scrollbar]:hidden"
      >
        {deals.map((d) => (
          <Link
            key={d.key}
            href={d.href}
            className="w-[240px] shrink-0 snap-start rounded border border-rule bg-paper p-3 no-underline hover:bg-sand-deep/30 sm:w-[260px]"
          >
            <div className="relative aspect-[4/3] overflow-hidden rounded-[2px] bg-sand-deep">
              {d.image && (
                <Image src={d.image} alt={`${d.brand} ${d.model}`} fill className="object-cover" sizes="260px" />
              )}
              <span className="absolute left-2 top-2 rounded-[2px] bg-rust px-1.5 py-0.5 font-mono text-[11px] font-semibold text-sand">
                −{d.pctOff}%
              </span>
              {d.low90d && (
                <span className="absolute right-2 top-2 rounded-[2px] bg-carbon px-1.5 py-0.5 font-mono text-[9.5px] uppercase tracking-[0.1em] text-sand">
                  90-day low
                </span>
              )}
            </div>
            <div className="mt-2.5 font-mono text-[10px] uppercase tracking-[0.12em] text-ink-50">
              {d.brand} · {d.kind}
            </div>
            <div className="truncate font-display text-[16px] font-medium tracking-[-0.015em] text-carbon">{d.model}</div>
            <div className="mt-1 flex items-baseline gap-2 font-mono">
              <span className="text-[15px] font-semibold text-carbon">A${d.price}</span>
              <span className="text-[11.5px] text-ink-50 line-through">A${d.was}</span>
            </div>
          </Link>
        ))}
      </div>
    </div>
  );
}
