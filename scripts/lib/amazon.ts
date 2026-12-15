// scripts/lib/amazon.ts
// Shared Amazon AU helpers for the price fetch and product discovery scripts:
// read a listing's buy-box price, tell an unavailable listing apart, and find
// a listing for a product that can actually be bought.

export const AMAZON_BASE = 'www.amazon.com.au';
export const AFFILIATE_TAG = 'trailgear-22';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TIMEOUT_MS = 12000;

export function affiliateUrl(asin: string): string {
  return `https://${AMAZON_BASE}/dp/${asin}?tag=${AFFILIATE_TAG}`;
}

export function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

export type PageResult =
  | { status: 'ok'; html: string }
  | { status: 'blocked' }
  | { status: 'error'; reason: string };

export async function fetchAmazonPage(url: string): Promise<PageResult> {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        'Accept-Language': 'en-AU,en;q=0.9',
        'Accept': 'text/html,application/xhtml+xml',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 503 || res.status === 429) return { status: 'blocked' };
    if (!res.ok) return { status: 'error', reason: `HTTP ${res.status}` };
    const html = await res.text();
    if (isBlockedPage(html)) return { status: 'blocked' };
    return { status: 'ok', html };
  } catch (e) {
    return { status: 'error', reason: e instanceof Error ? e.message : String(e) };
  }
}

// ── Reading a listing ─────────────────────────────────────────────

function cleanPrice(raw: string): number | null {
  const n = parseFloat(raw.replace(/,/g, ''));
  return n > 0 ? n : null;
}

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

/** Amazon's "Currently unavailable" box for a listing with no seller. */
export function isUnavailablePage(html: string): boolean {
  return /id="outOfStock"|Currently unavailable\./.test(html);
}

export function isBlockedPage(html: string): boolean {
  return /captcha|Type the characters you see|api-services-support@amazon\.com|To discuss automated access/i.test(html);
}

export function extractTitle(html: string): string {
  const m = html.match(/id="productTitle"[^>]*>\s*([^<]+)/) ?? html.match(/<title>([^<]+)/);
  return m ? decodeEntities(m[1]).trim() : '';
}

export function extractImageUrl(html: string): string | null {
  const m = html.match(/"hiRes":"([^"]+)"/);
  const id = m?.[1].replace(/\\/g, '').split('/I/')[1]?.split('._')[0];
  return id ? `https://m.media-amazon.com/images/I/${id}._AC_SL1500_.jpg` : null;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

// ── Finding a buyable listing ─────────────────────────────────────

function words(s: string): string[] {
  return decodeEntities(s)
    .toLowerCase()
    .replace(/[^a-z0-9.+]+/g, ' ')
    .split(' ')
    .filter(Boolean);
}

/**
 * True when every word of the brand and model appears in the title as a
 * whole word, so "Vaporfly 3" does not match "Vaporfly Next% 2" and
 * "TrailFly G 270 V3" does not match a V2 listing.
 */
export function titleMatches(title: string, brand: string, model: string): boolean {
  const t = new Set(words(title));
  const wanted = [...words(brand), ...words(model)];
  return wanted.length > 0 && wanted.every((w) => t.has(w));
}

export interface Listing {
  asin: string;
  url: string; // affiliate link
  price_aud: number;
  title: string;
  imageUrl: string | null;
}

/**
 * Search Amazon AU for a product and return the first listing whose title
 * matches it and that has a buy-box price, i.e. one a visitor can buy.
 * Checks at most `maxCandidates` product pages. Returns null if none is
 * found, and 'blocked' if Amazon refused the requests.
 */
export async function findAvailableListing(
  brand: string,
  model: string,
  opts: { maxCandidates?: number; delayMs?: number; skipAsins?: string[] } = {},
): Promise<Listing | null | 'blocked'> {
  const maxCandidates = opts.maxCandidates ?? 5;
  const delayMs = opts.delayMs ?? 2000;
  const skip = new Set(opts.skipAsins ?? []);

  const search = await fetchAmazonPage(
    `https://${AMAZON_BASE}/s?k=${encodeURIComponent(`${brand} ${model}`)}`
  );
  if (search.status === 'blocked') return 'blocked';
  if (search.status !== 'ok') return null;

  // Organic results only: sponsored slots are often other products.
  const candidates: string[] = [];
  const resultRe = /data-asin="(B0[A-Z0-9]{8})"[^>]*data-component-type="s-search-result"([\s\S]*?)(?=data-component-type="s-search-result"|$)/g;
  for (const m of search.html.matchAll(resultRe)) {
    const [, asin, block] = m;
    if (skip.has(asin) || candidates.includes(asin)) continue;
    if (/AdHolder|s-sponsored|Sponsored/.test(block.slice(0, 3000))) continue;
    candidates.push(asin);
  }
  // Fall back to any /dp/ link if Amazon changed the result markup.
  if (candidates.length === 0) {
    for (const m of search.html.matchAll(/\/dp\/(B0[A-Z0-9]{8})/g)) {
      if (!skip.has(m[1]) && !candidates.includes(m[1])) candidates.push(m[1]);
    }
  }

  for (const asin of candidates.slice(0, maxCandidates)) {
    await sleep(delayMs);
    const page = await fetchAmazonPage(`https://${AMAZON_BASE}/dp/${asin}`);
    if (page.status === 'blocked') return 'blocked';
    if (page.status !== 'ok') continue;
    const title = extractTitle(page.html);
    if (!titleMatches(title, brand, model)) continue;
    const price = extractBuyBoxPrice(page.html);
    if (price === null) continue;
    return { asin, url: affiliateUrl(asin), price_aud: price, title, imageUrl: extractImageUrl(page.html) };
  }
  return null;
}
