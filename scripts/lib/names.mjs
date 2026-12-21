// Is a product of a key store the same game as an app on Steam? Used by every program that compares a feed with Steam.
// The same name rules as the main site (scripts/steam.mjs there).
const EDITION_WORDS = /\b(goty|game of the year|definitive|directors? cut|director s cut|complete|ultimate|deluxe|enhanced|remastered|gold|legendary|premium|anniversary)\b/g;
const clean = (s) => s.toLowerCase().replace(/[™®©]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').replace(/^the /, '').trim();
const GENERIC = /\b(goty|game of the year|definitive|directors? cut|director s cut|general|complete|ultimate|deluxe|standard|enhanced|remastered|gold|legendary|premium|anniversary|digital|edition)\b/g;
const core = (s) => clean(s).replace(GENERIC, '').replace(/\s+/g, ' ').trim();
const editionSet = (s) => [...new Set(clean(s).match(EDITION_WORDS) ?? [])].sort().join(',');
// "Game Name PC Steam CD Key" -> "Game Name"
const productTitle = (name) => name.replace(/\b(PC|Steam|Global|Europe|EU|ROW|CD Key|Key|Digital|Download)\b/gi, ' ').replace(/\s+/g, ' ').trim();

// The Steam game and the product must be the same game AND the same edition, or the price comparison is wrong.
export const sameProduct = (productName, steamName) => {
  const k = productTitle(productName);
  return core(k) !== '' && core(k) === core(steamName) && editionSet(k) === editionSet(steamName);
};

// ["dlc", "gift"] -> a test for these whole words in a product name
export const wordsRe = (words) => new RegExp(`\\b(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'i');
