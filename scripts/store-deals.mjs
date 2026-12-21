// Every morning: reads the product feeds of the stores in data/store-rules.json (Admitad), keeps the PC games that cost clearly less
// than on Steam TODAY, checks them on Steam (reviews, content flags) and writes a small file per store: data/<store>.json.
// The main site reads those files. One program for every store whose feed has the Steam number of the game; the differences between
// stores (column names, filters, limits) are settings. Kinguin has its own program (scripts/kinguin-deals.mjs): its feed is 100 times bigger.
//
// The price we compare with is the CURRENT Steam price: a number the buyer can check. A "discount" written in the feed is never used.
// One store that fails does not stop the others; its old file stays as it was and the program ends with an error at the end.
//
// Secrets come from the environment (GitHub Secrets): ADMITAD_FEED_USER, ADMITAD_FEED_CODE. They are never written anywhere.
//
// Usage: node scripts/store-deals.mjs [store]      (default: every store in data/store-rules.json)

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { feedUrl, readFeed } from './lib/admitad.mjs';
import { createSteam } from './lib/steam.mjs';
import { sameProduct, wordsRe } from './lib/names.mjs';

const USER = process.env.ADMITAD_FEED_USER;
const CODE = process.env.ADMITAD_FEED_CODE;
if (!USER || !CODE) {
  console.error('ADMITAD_FEED_USER / ADMITAD_FEED_CODE are not set (GitHub: Settings -> Secrets and variables -> Actions).');
  process.exit(1);
}

const { about, ...stores } = JSON.parse(readFileSync('data/store-rules.json', 'utf8'));
const feeds = JSON.parse(readFileSync('data/feeds.json', 'utf8'));
const only = process.argv[2];
if (only && !stores[only]) throw new Error(`"${only}" is not in data/store-rules.json`);

const money = (n) => `$${n.toFixed(2)}`;
const cell = (s) => String(s).replace(/\|/g, '\\|');

async function storeDeals(store, rules, steam) {
  const feedId = feeds[store]?.feeds?.[rules.feed];
  if (!feedId) throw new Error(`Feed "${store}/${rules.feed}" is not in data/feeds.json`);
  const c = rules.columns;
  const excluded = wordsRe(rules.excludeNames);
  const count = { products: 0, kept: 0, withSteamNumber: 0, nameOk: 0, priceInRange: 0, uniqueGames: 0 };
  let col = null, modified = 0;
  const best = new Map(); // Steam number -> the cheapest matching product

  // 1. The feed.
  const started = Date.now();
  const dl = await readFeed(feedUrl(feeds[store].site, feedId, USER, CODE), (r) => {
    if (!col) {
      col = Object.fromEntries(r.map((h, i) => [h.replace(/^\uFEFF/, ''), i]));
      const missing = [...Object.values(c), ...Object.keys(rules.keep)].filter((n) => col[n] === undefined);
      if (missing.length) throw new Error(`The feed changed: no columns ${missing.join(', ')}. The settings need an update.`);
      return;
    }
    if (r.length < 5) return;
    const v = (n) => r[col[n]] ?? '';
    count.products++;
    modified = Math.max(modified, Number(v(c.modified)) || 0);
    if (!Object.entries(rules.keep).every(([n, values]) => values.includes(v(n)))) return; count.kept++;
    const steamId = v(c.steamId);
    if (!/^[1-9]\d*$/.test(steamId)) return; count.withSteamNumber++;
    if (excluded.test(v(c.name))) return; count.nameOk++;
    const price = Number(v(c.price));
    if (!(price >= rules.minPrice && price <= rules.maxPrice)) return; count.priceInRange++;
    if (!best.has(steamId) || price < best.get(steamId).price) best.set(steamId, { steamId, id: v(c.id), name: v(c.name), price, url: v(c.url), picture: v(c.picture) });
  }, { user: USER, code: CODE });
  count.uniqueGames = best.size;
  if (count.products < rules.minProducts) throw new Error(`The feed has only ${count.products} products (at least ${rules.minProducts} expected); nothing was written.`);

  // 2. Steam prices. No answer for most games = Steam is down: the old file is better than an empty one.
  const prices = await steam.prices([...best.keys()]);
  const vsSteam = { noAnswer: 0, noPrice: 0, steamTooCheap: 0, notCheaperEnough: 0, tooCheap: 0, passed: 0 };
  const cheaper = [];
  for (const p of best.values()) {
    const s = prices.get(p.steamId);
    if (s === undefined) { vsSteam.noAnswer++; continue; }
    if (s === null) { vsSteam.noPrice++; continue; }
    if (s.final < rules.minSteamPrice) { vsSteam.steamTooCheap++; continue; }
    const savingsPct = Math.round((1 - p.price / s.final) * 100);
    if (savingsPct < rules.minSavingsPct) { vsSteam.notCheaperEnough++; continue; }
    if (savingsPct > rules.maxSavingsPct) { vsSteam.tooCheap++; continue; }
    vsSteam.passed++;
    cheaper.push({ ...p, steamPrice: s.final, steamWas: s.initial, steamDiscountPct: s.discountPct, savingsPct });
  }
  if (best.size && vsSteam.noAnswer > best.size / 2) throw new Error(`Steam gave no price for ${vsSteam.noAnswer} of ${best.size} games; nothing was written.`);

  // 3. Quality.
  await steam.reviewsMany(cheaper.map((x) => x.steamId));
  const quality = { fewReviews: 0, lowScore: 0, notAGame: 0, otherEdition: 0, adult: 0, steamError: 0, accepted: 0 };
  const deals = [];
  for (const x of cheaper) {
    try {
      const { total = 0, pct = 0 } = (await steam.reviews(x.steamId)) ?? {};
      if (total < rules.minReviews) { quality.fewReviews++; continue; }
      if (pct < rules.minPositive) { quality.lowScore++; continue; }
      const app = await steam.details(x.steamId);
      if (!app || app.type !== 'game') { quality.notAGame++; continue; }
      if (!sameProduct(x.name, app.name)) { quality.otherEdition++; console.log(`other edition: "${x.name}" / Steam "${app.name}"`); continue; }
      if (app.descriptors?.some((d) => rules.adultFlags.includes(d))) { quality.adult++; continue; }
      quality.accepted++;
      deals.push({
        steamId: Number(x.steamId), title: app.name, productName: x.name, productId: x.id, price: x.price,
        steamPrice: x.steamPrice, steamWas: x.steamWas, steamDiscountPct: x.steamDiscountPct, savingsPct: x.savingsPct,
        reviews: { total, positivePct: pct }, url: x.url, image: app.image || x.picture, checkedAt: new Date().toISOString(),
      });
    } catch (e) {
      quality.steamError++;
      console.warn(`Skipped ${x.steamId}: ${e.message}`);
    }
  }
  if (cheaper.length && quality.steamError > cheaper.length / 2) throw new Error(`Steam did not answer for ${quality.steamError} of ${cheaper.length} games; nothing was written.`);
  deals.sort((a, b) => b.reviews.total - a.reviews.total || b.savingsPct - a.savingsPct);
  deals.length = Math.min(deals.length, rules.maxOutput);

  // 4. The file and the report.
  const out = {
    generatedAt: new Date().toISOString(),
    feed: { store, feed: rules.feed, id: feedId, products: count.products, megabytes: Math.round(dl.bytes / 1e5) / 10, seconds: Math.round((Date.now() - started) / 1000), lastModifiedInFeed: modified ? new Date(modified * 1000).toISOString() : null },
    rules: { minSteamPrice: rules.minSteamPrice, minSavingsPct: rules.minSavingsPct, maxSavingsPct: rules.maxSavingsPct, minReviews: rules.minReviews, minPositive: rules.minPositive },
    count: deals.length,
    deals,
  };
  writeFileSync(`data/${store}.json`, JSON.stringify(out, null, 1) + '\n');
  return [
    `# ${store} deals, ${out.generatedAt.slice(0, 10)}`, '',
    `Games written to data/${store}.json: **${deals.length}**. Feed: ${count.products} products, ${out.feed.megabytes} MB, all together ${out.feed.seconds} s.`, '',
    '| Step | Count |', '|---|---|',
    ...Object.entries(count).map(([k, n]) => `| feed: ${k} | ${n} |`),
    ...Object.entries(vsSteam).map(([k, n]) => `| steam price: ${k} | ${n} |`),
    ...Object.entries(quality).map(([k, n]) => `| quality: ${k} | ${n} |`), '',
    `| Game | ${store} | Steam now | Cheaper | Reviews |`, '|---|---|---|---|---|',
    ...deals.map((d) => `| ${cell(d.title)} | ${money(d.price)} | ${money(d.steamPrice)} | ${d.savingsPct}% | ${d.reviews.positivePct}% of ${d.reviews.total} |`), '',
  ].join('\n');
}

const steam = await createSteam();
mkdirSync('reports', { recursive: true });
let failed = 0;
for (const [store, rules] of Object.entries(stores)) {
  if (only && store !== only) continue;
  let text;
  try {
    text = await storeDeals(store, rules, steam);
    writeFileSync(`reports/${store}-summary.md`, text);
  } catch (e) {
    failed++;
    text = `# ${store} deals: FAILED\n\n${e.message}\n`;
  }
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n', { flag: 'a' });
}
await steam.save();
if (failed) process.exitCode = 1;
