// scripts/amazon-page.ts
// Shared Amazon AU page reading for the daily scripts (fetch-prices,
// discover-products, relink-amazon). Everything here works on raw HTML so it
// can be checked against saved pages.

const AMAZON_BASE = 'www.amazon.com.au';
export const AFFILIATE_TAG = 'trailgear-22';
const TIMEOUT_MS = 12000;
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

export function productUrl(asin: string): string {
  return `https://${AMAZON_BASE}/dp/${asin}?tag=${AFFILIATE_TAG}`;
}

// ── Fetching ──────────────────────────────────────────────────────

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
        Accept: 'text/html,application/xhtml+xml',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 503 || res.status === 429) return { status: 'blocked' };
    if (!res.ok) return { status: 'error', reason: `HTTP ${res.status}` };
    return { status: 'ok', html: await res.text() };
  } catch (e) {
    return { status: 'error', reason: e instanceof Error ? e.message : String(e) };
  }
}

// ── Product page ──────────────────────────────────────────────────

function cleanPrice(raw: string): number | null {
  const n = parseFloat(raw.replace(/,/g, ''));
  return n > 0 ? n : null;
}

export type ScrapeResult =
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

/** The listing's own title (#productTitle), or null. */
export function extractTitle(html: string): string | null {
  const m = /id="productTitle"[^>]*>([\s\S]*?)<\/span>/i.exec(html);
  return m ? decodeEntities(m[1]).replace(/\s+/g, ' ').trim() || null : null;
}

/** Main product image as a stable 1500px CDN URL, or null. */
export function extractImageUrl(html: string): string | null {
  const m = /"hiRes":"(https:[^"]+)"/.exec(html) ?? /"large":"(https:[^"]+)"/.exec(html);
  const id = m?.[1].replace(/\\/g, '').split('/I/')[1]?.split('._')[0];
  return id ? `https://m.media-amazon.com/images/I/${id}._AC_SL1500_.jpg` : null;
}

/** Price and stock for a product page. */
export function readListing(html: string): ScrapeResult {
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

// ── Search results ────────────────────────────────────────────────

export type SearchResult = { asin: string; title: string; sponsored: boolean };

/**
 * Result cards on a search page, in page order. Amazon (Dec 2026) puts the
 * brand in its own small <h2> and the product name in a second <h2
 * aria-label="..."> inside the result link, so the title is both joined.
 * Older cards with a single title <h2> still parse.
 */
export function searchResults(searchHtml: string): SearchResult[] {
  const out: SearchResult[] = [];
  const re = /<div[^>]*data-asin="(B[A-Z0-9]{9})"[^>]*data-component-type="s-search-result"[^>]*>/g;
  const starts = [...searchHtml.matchAll(re)];
  for (let i = 0; i < starts.length; i++) {
    const asin = starts[i][1];
    if (out.some((r) => r.asin === asin)) continue;
    const from = starts[i].index!;
    const to = i + 1 < starts.length ? starts[i + 1].index! : from + 20000;
    const card = searchHtml.slice(from, to);
    const headings = [...card.matchAll(/<h2([^>]*)>([\s\S]*?)<\/h2>/gi)].map((m) => {
      const label = /aria-label="([^"]*)"/i.exec(m[1])?.[1];
      return decodeEntities(label ?? m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    }).filter(Boolean);
    // Skip the brand heading when the name already starts with it.
    const title = headings.length > 1 && headings[1].toLowerCase().startsWith(headings[0].toLowerCase())
      ? headings.slice(1).join(' ')
      : headings.join(' ');
    out.push({ asin, title, sponsored: /AdHolder|puis-sponsored-label|>Sponsored</i.test(card) });
  }
  return out;
}

/**
 * ASINs of organic (non-sponsored) results, in page order. Sponsored results
 * are often a different product or an unrelated variant.
 */
export function organicAsins(searchHtml: string): string[] {
  return searchResults(searchHtml).filter((r) => !r.sponsored).map((r) => r.asin);
}

/** True for a women's listing: "Women's", "Womens", "Women’s", "Ladies". */
export function isWomensTitle(title: string): boolean {
  return /\bwom[ae]n(?:['’]?s)?\b|\bladies\b/i.test(title);
}

// ── Matching a listing to a product ───────────────────────────────

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, ' ');
}

function tokens(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/(\d+)\s+v(\d+)/g, '$1v$2') // "1080 v14" → "1080v14"
    .replace(/[^a-z0-9.+]+/g, ' ')
    .split(' ')
    .filter(Boolean);
}

/**
 * True when a listing title is for this brand + model: every model token
 * appears, numbers match exactly (so "TrailFly G 270 V2" doesn't pass for
 * "V3", "1080v13" doesn't pass for "1080v14"), and it isn't an obviously
 * different product type.
 */
export function titleMatches(title: string, brand: string, model: string): boolean {
  const t = tokens(title);
  const brandTokens = tokens(brand.replace(/athletic|running|energy/gi, ''));
  if (!brandTokens.every((b) => t.includes(b))) return false;

  const modelTokens = tokens(model);
  if (!modelTokens.every((m) => t.includes(m))) return false;

  // A version marker in the title (v2, 1080v13) must be one the model
  // names, so "TrailFly G 270 V2" doesn't pass for a V3 product.
  const versions = t.filter((x) => /^v\d+$|\dv\d+$/.test(x));
  if (versions.some((v) => !modelTokens.includes(v))) return false;

  // Bundles and sets (e.g. "ADV Skin 5 Set" with flasks) cost far more
  // than the product itself.
  if (/\b(set|bundle|combo|kit)\b/i.test(title) && !/\b(set|bundle|combo|kit|pack)\b/i.test(model)) {
    return false;
  }

  if (/hiking shoe|walking shoe|socks|insole|laces|replacement|case for/i.test(title) && !/hik|walk|sock|insole|lace/i.test(model)) {
    return false;
  }
  return true;
}

export type Listing = {
  asin: string;
  url: string;
  title: string;
  price_aud: number;
  imageUrl: string | null;
};

/**
 * Search Amazon AU for brand + model and return the first organic result
 * that matches the product and can be bought now. Checks at most
 * `maxTries` product pages. Returns null if none qualifies.
 */
export async function findInStockListing(
  brand: string,
  model: string,
  opts: { maxTries?: number; delayMs?: number; skipAsins?: string[]; maxPrice?: number } = {},
): Promise<Listing | null> {
  const { maxTries = 5, delayMs = 2000, skipAsins = [], maxPrice } = opts;
  const search = await fetchAmazonPage(
    `https://${AMAZON_BASE}/s?k=${encodeURIComponent(`${brand} ${model}`)}`,
  );
  if (search.status !== 'ok') return null;

  // Prefer men's or unisex listings; keep a women's match as a fallback.
  let womens: Listing | null = null;
  const organic = searchResults(search.html).filter((r) => !r.sponsored);
  // Check men's and unisex cards first: when women's listings fill the top
  // of the results, the men's one could otherwise fall outside maxTries.
  let asins = [
    ...organic.filter((r) => !isWomensTitle(r.title)),
    ...organic.filter((r) => isWomensTitle(r.title)),
  ].map((r) => r.asin);
  // Fall back to any product link if Amazon changed the result markup; the
  // title check below still rejects other products.
  if (asins.length === 0) {
    asins = [...new Set([...search.html.matchAll(/\/dp\/(B0[A-Z0-9]{8})/g)].map((m) => m[1]))];
  }
  asins = asins.filter((a) => !skipAsins.includes(a));
  for (const asin of asins.slice(0, maxTries)) {
    await sleep(delayMs);
    const page = await fetchAmazonPage(`https://${AMAZON_BASE}/dp/${asin}`);
    if (page.status !== 'ok') continue;
    const title = extractTitle(page.html);
    if (!title || !titleMatches(title, brand, model)) continue;
    const listing = readListing(page.html);
    if (listing.status !== 'ok' || listing.source !== 'buybox') continue;
    // Far above RRP usually means a bundle or the wrong product.
    if (maxPrice && listing.price_aud > maxPrice) continue;
    const found: Listing = {
      asin,
      url: productUrl(asin),
      title,
      price_aud: listing.price_aud,
      imageUrl: extractImageUrl(page.html),
    };
    if (!isWomensTitle(title)) return found;
    womens ??= found;
  }
  return womens;
}

/** ASIN from an Amazon product URL, or null. */
export function asinFromUrl(url: string | null | undefined): string | null {
  return url?.match(/\/dp\/(B[A-Z0-9]{9})/)?.[1] ?? null;
}
