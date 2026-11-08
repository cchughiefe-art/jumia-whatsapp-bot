export const normalized = value => String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const words = value => normalized(value).split(/\s+/).filter(Boolean);
const singular = value => value.length > 4 && value.endsWith('s') ? value.slice(0, -1) : value;
const groups = [
  { test: /earbuds?|earphones?|headphones?|headsets?|airpods?|\w*buds\d*/, hints: ['Bluetooth & Corded Headsets', 'Headphones', 'Earphones'] },
  { test: /back glass|replacement glass|phone glass|back panel/, hints: ['Phone Spare Parts', 'Replacement Parts', 'Phone Accessories'] },
  { test: /phone case|phone cover|protective case/, hints: ['Phone Cases', 'Phone Covers'] },
  { test: /power ?bank/, hints: ['Power Banks'] },
  { test: /chargers?|charging|usb cable|type c cable/, hints: ['Chargers', 'USB Cables'] },
  { test: /smart ?watch/, hints: ['Smart Watches', 'Wearable Technology'] },
  { test: /speakers?/, hints: ['Bluetooth Speakers', 'Portable Speakers'] }
];
export function categoryHints(value) { return groups.find(group => group.test.test(normalized(value)))?.hints || []; }
const stop = new Set(['a', 'an', 'and', 'the', 'for', 'with', 'new', 'premium', 'wireless', 'replacement', 'colour', 'color', 'options', 'black', 'white', 'blue', 'red', 'gold']);
const distance = (a, b) => {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 0; i < a.length; i++) {
    const next = [i + 1];
    for (let j = 0; j < b.length; j++) next.push(Math.min(next[j] + 1, row[j + 1] + 1, row[j] + (a[i] === b[j] ? 0 : 1)));
    row = next;
  }
  return row[b.length];
};
export function referenceScore(kind, item, keyword) {
  const name = normalized(item.name), query = normalized(keyword);
  if (!query || !name) return 0;
  if (name === query) return 1000;
  if (kind === 'brands') {
    if (name.replaceAll(' ', '') === query.replaceAll(' ', '')) return 950;
    if (name.startsWith(query)) return 800;
    if (name.includes(query)) return 600;
    // Similar spellings are suggestions only: never silently substitute a brand.
    return query.length >= 4 && name.length <= 80 && query.length <= 80 &&
      Math.abs(name.length - query.length) <= 2 && distance(name, query) <= (query.length > 7 ? 2 : 1) ? 200 : 0;
  }
  const path = normalized(item.completePath || item.name), leaves = words(name).map(singular), ancestors = words(path).map(singular);
  const hints = categoryHints(keyword).map(normalized);
  let score = name.includes(query) ? 700 : path.includes(query) ? 400 : 0;
  for (const hint of hints) {
    const terms = words(hint).map(singular);
    if (terms.every(term => ancestors.includes(term))) score = Math.max(score, 650);
    if (terms.some(term => leaves.includes(term) && !['phone', 'accessory', 'accessorie', 'part', 'bluetooth', 'corded'].includes(term))) score = Math.max(score, 550);
  }
  const terms = words(query).map(singular).filter(word => !stop.has(word) && word.length > 2);
  score += terms.filter(word => leaves.includes(word)).length * 100;
  if (!hints.length) score += terms.filter(word => ancestors.includes(word)).length * 25;
  return score;
}
export function suggestedSku(name, draftId) {
  const base = normalized(name).toUpperCase().replaceAll(' ', '-').slice(0, 78).replace(/-+$/, '') || 'PRODUCT';
  return base + '-' + String(draftId).replace(/[^a-z0-9]/gi, '').slice(0, 8).toUpperCase();
}
export function variationSuggestions(name) {
  const colours = ['Black', 'White', 'Blue', 'Red', 'Green', 'Gold', 'Silver', 'Purple', 'Pink', 'Grey', 'Gray', 'Brown'];
  const tokens = words(name);
  return [...colours.filter(colour => tokens.includes(colour.toLowerCase())), 'Standard'];
}
export function brandHint(name) {
  const first = String(name || '').trim().split(/\s+/)[0];
  return first && /^[\p{L}][\p{L}&'-]{1,30}$/u.test(first) && !stop.has(first.toLowerCase()) &&
    !['phone', 'iphone', 'bluetooth', 'earbuds', 'earphones', 'headphones', 'headset', 'glass', 'standard', 'generic'].includes(first.toLowerCase()) ? first : undefined;
}
