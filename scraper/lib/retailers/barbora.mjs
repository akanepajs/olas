// Barbora Latvia scraper (barbora.lv, Maxima Group's online grocery). The eggs
// category is publicly accessible and server-rendered. Since the 2026-10-28 site
// relaunch (Remix app, category URLs under /c/<shortId>/...) the product objects
// sit in the `window.__remixContext = { ... }` JSON, in a React Query cache entry
// whose data has an `inventories` array. Each object has `id`, `title`, `price`
// and `categoryPathUrl`. The production system is in the title (kūtī dētas /
// brīvi turētu / bio / eko). Before the relaunch the same objects were in a
// `window.b_productList = [ ... ]` array (versions/barbora_20261102v1.mjs).
// Since about 2026-12-14 the site runs on React Router 7: the same loader data is
// sent as `window.__reactRouterContext.streamController.enqueue("...")` text, a
// flat JSON array whose entries point to each other by index (decodeStream below).
// The Remix format is still read if it ever comes back.

import { classify, isShellEgg } from "../classify.mjs";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const CATEGORIES = [
  "https://barbora.lv/c/ATPC/piena-produkti-un-olas/olas",            // parent eggs category (complete)
  "https://barbora.lv/c/ZEX6/piena-produkti-un-olas/olas/vistu-olas", // chicken eggs subcategory (belt and braces)
];
const MARKER = "window.__remixContext = ";
const STREAM_RE = /__reactRouterContext\.streamController\.enqueue\(("(?:[^"\\]|\\.)*")\)/g;

// String-aware bracket scan from html[start] (an opening bracket): only count
// brackets OUTSIDE JSON string literals, so a stray bracket inside a product
// title cannot truncate the value. Returns the index just past the match.
function scanJsonEnd(html, start) {
  const open = html[start], close = open === "{" ? "}" : "]";
  let depth = 0, inStr = false, esc = false, j = start;
  for (; j < html.length; j++) {
    const c = html[j];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close) { depth--; if (depth === 0) return j + 1; }
  }
  return j;
}

// Rebuild the loader data from React Router's streamed text. The first line is a
// flat array: entry 0 is the root, an object {"_1": 2} means {[flat[1]]: flat[2]},
// a list of numbers is a list of entry indexes, and a negative index stands for
// null/undefined/NaN and similar. Lists that start with a string are special types
// (dates, promises); none carries product data, so they become null.
function decodeStream(text) {
  const flat = JSON.parse(text.split("\n", 1)[0]);
  const memo = new Map();
  const get = (i) => {
    if (i < 0) return null;
    if (memo.has(i)) return memo.get(i);
    const v = flat[i];
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) {
      if (typeof v[0] === "string") return null;
      const arr = [];
      memo.set(i, arr);
      for (const ref of v) arr.push(get(ref));
      return arr;
    }
    const obj = {};
    memo.set(i, obj);
    for (const [k, ref] of Object.entries(v)) obj[flat[Number(k.slice(1))]] = get(ref);
    return obj;
  };
  return get(0);
}

// loaderData (route -> data) from either page format, or null if neither is there.
function extractLoaderData(html) {
  try {
    const i = html.indexOf(MARKER);
    if (i >= 0) {
      const start = html.indexOf("{", i);
      return JSON.parse(html.slice(start, scanJsonEnd(html, start)))?.state?.loaderData;
    }
    const text = [...html.matchAll(STREAM_RE)].map(m => JSON.parse(m[1])).join("");
    return text ? decodeStream(text)?.loaderData : null;
  } catch (e) {
    console.error(`  Barbora: page-data parse failed (${e.message})`);
    return null;
  }
}

function extractProductList(html) {
  // Take the inventories from every route's query cache rather than one named
  // route, so a renamed route file does not break the scrape.
  const out = [];
  for (const route of Object.values(extractLoaderData(html) || {})) {
    for (const q of route?.dehydratedState?.queries || []) {
      const d = q?.state?.data;
      if (!Array.isArray(d?.inventories)) continue;
      if (typeof d.count === "number" && d.count > d.inventories.length) {
        console.error(`  Barbora: page lists ${d.inventories.length} of ${d.count} products (pagination not handled)`);
      }
      out.push(...d.inventories);
    }
  }
  return out;
}

// One-line description of a response that yielded no products, so a red CI run
// shows whether Barbora returned an error code, a block/challenge page, or a
// normal page without the product-list marker. For a refused request the
// Cloudflare headers say whether it was a challenge ("cf-mitigated: challenge")
// or a plain block, and the cf-ray id locates it in Cloudflare's logs.
function describe(url, status, html, headers) {
  const slug = url.replace("https://barbora.lv/", "");
  if (html == null) return typeof status === "number" ? `${slug}: HTTP ${status}` : `${slug}: ${status}`;
  const t = html.match(/<title>([^<]{0,80})/i);
  const marker = html.includes(MARKER) ? "Remix marker present" : html.includes("streamController.enqueue(") ? "React Router stream present" : "no page-data marker";
  const cf = headers
    ? ["server", "cf-mitigated", "cf-ray"].filter(h => headers.get(h)).map(h => `${h}=${headers.get(h)}`).join(" ")
    : "";
  return `${slug}: HTTP ${status}, ${html.length} chars, ${marker}, title "${t ? t[1].trim() : ""}"${cf ? `, ${cf}` : ""}`;
}

// Fetch one category page and parse it, retrying when the response is not OK or
// yields no products. 2026-09-26: a single run got nothing from both pages while
// a re-run 8 minutes later (same runner type) got the usual 15 products; the
// old code discarded the HTTP status, so the cause was unrecoverable.
// 2026-10-02: Cloudflare answered 403 to all six GitHub-runner attempts over ~2
// minutes while the same request from a residential IP got 200, and a re-run
// ~20 minutes later succeeded. The body of a refused response is now read too,
// so the log shows what kind of refusal it was. Longer waits live in the
// workflow (daily-scrape.yml re-runs the whole scrape after 10 and 20 minutes).
async function fetchProducts(url, waits) {
  const tries = [];
  for (let attempt = 0; ; attempt++) {
    let status = "network error", html = null, headers = null, products = [];
    try {
      const r = await fetch(url, { headers: { "User-Agent": UA, "Accept-Language": "lv-LV,lv;q=0.9,en;q=0.8" } });
      status = r.status;
      headers = r.headers;
      html = await r.text();
      if (r.ok) products = extractProductList(html);
    } catch (e) { status = `network error (${e.message})`; }
    if (products.length) return { products, tries };
    tries.push(describe(url, status, html, headers));
    if (attempt >= waits.length) return { products, tries };
    await new Promise(res => setTimeout(res, waits[attempt]));
  }
}

// Eggs per pack from the title; same pattern as packCount() in run_scrape_lv.mjs.
const PACK_RE = /(\d+)\s*(?:gab|gb)\b/i;

// Product-page description for a listing whose title carries no housing type
// (2026-12-12: "Vistu olas A kategorija XL BALTICOVO 10gab." has the meta
// description "Kūtī dētas olas BALTICOVO XL"). The <meta name="description"> tag
// is read first, then the "description" field of the page JSON. One request, no
// retry: on any failure the listing stays unclassified and the reason is logged.
async function fetchDescription(url) {
  const r = await fetch(url, { headers: { "User-Agent": UA, "Accept-Language": "lv-LV,lv;q=0.9,en;q=0.8" } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const html = await r.text();
  const meta = html.match(/<meta\s+name="description"\s+content="([^"]*)"/i);
  if (meta && meta[1].trim()) {
    return meta[1].replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").trim();
  }
  const js = html.match(/"description":("(?:[^"\\]|\\.)*")/);
  if (js) return JSON.parse(js[1]).trim();
  throw new Error("no description on the product page");
}

export async function scrape({ waits = [15_000, 45_000] } = {}) {
  const out = [];
  const seen = new Set();
  const failures = [];
  let outOfStock = 0;
  for (const url of CATEGORIES) {
    const { products, tries } = await fetchProducts(url, waits);
    if (tries.length) console.log(`  Barbora: ${products.length ? "recovered after" : "gave up after"} ${tries.length} failed attempt(s): ${tries.join(" | ")}`);
    if (!products.length) failures.push(tries[tries.length - 1]);
    for (const p of products) {
      const id = p.id || p.title;
      if (!p.title || seen.has(id)) continue;
      seen.add(id);
      // Barbora keeps out-of-stock lines in the category with status "outOfStock"
      // (2026-11-21: 5 of 8 shell-egg lines, incl. the 4 cheapest). Only lines
      // that can be bought online that day are counted, the same rule as Rimi
      // (Art's ruling 2026-12-13, reversing the count-all rule of 2026-12-12).
      const inStock = typeof p.status !== "string" || p.status === "active";
      if (!inStock) {
        console.log(`  Barbora: skipped out-of-stock "${p.title}" (status ${p.status})`);
        outOfStock++;
        continue;
      }
      const price = p.price;
      out.push({
        retailer: "Barbora",
        source: "barbora_html",
        sku_id: `barbora_${id}`,
        product_id: id,
        name: p.title,
        price_text: price != null ? `${price} EUR` : "",
        unit_price: null,
        category_path: (p.categoryPathUrl || "").replace(/^c\/[^/]+\//, ""),
        product_url: p.url ? `https://barbora.lv/produkti/${p.url}` : "",
        stock_status: typeof p.status === "string" ? p.status : "",
        tipo_produccion: "",
      });
    }
    await new Promise(res => setTimeout(res, 300));
  }
  if (outOfStock) console.log(`  Barbora: skipped ${outOfStock} product(s) not in stock`);
  if (out.length === 0) throw new Error(`Barbora: no products parsed after retries (${failures.join(" | ")})`);

  // Shell-egg listings whose title gives no housing type: read the product-page
  // description, one page at a time, and pass it to the classifier with the name.
  for (const row of out) {
    if (!isShellEgg(row) || classify(row).code !== null) continue;
    if (!row.product_url) { console.log(`  Barbora: "${row.name}" unclassified; no product URL`); continue; }
    try {
      row.description = await fetchDescription(row.product_url);
      const c = classify(row);
      console.log(`  Barbora: "${row.name}" product page says "${row.description}" -> ${c.code === null ? "still unclassified" : `code ${c.code}`}`);
    } catch (e) {
      console.log(`  Barbora: "${row.name}" unclassified; product page fetch failed (${e.message})`);
    }
    await new Promise(res => setTimeout(res, 300));
  }
  return out;
}
