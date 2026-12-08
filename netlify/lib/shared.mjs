import { getStore } from '@netlify/blobs';
import { createHmac, createHash, timingSafeEqual } from 'node:crypto';
import seed from '../../site/_data/content.json' with { type: 'json' };

/* ── Storage ──
   "site"    → content.json (live) + history/<timestamp> snapshots
   "private" → stripe secret key (never sent to the browser)
   "media"   → uploaded photos, served at /media/<key>                 */
export const siteStore = () => getStore({ name: 'site', consistency: 'strong' });
export const privateStore = () => getStore({ name: 'private', consistency: 'strong' });
export const mediaStore = () => getStore({ name: 'media', consistency: 'strong' });

export async function loadContent() {
  const live = await siteStore().get('content', { type: 'json' });
  return normalize(live || seed);
}

export async function getStripeKey() {
  if (process.env.STRIPE_SECRET_KEY) return { secretKey: process.env.STRIPE_SECRET_KEY, source: 'env' };
  const saved = await privateStore().get('stripe', { type: 'json' });
  return saved && saved.secretKey ? { ...saved, source: 'admin' } : null;
}

/* ── Responses ── */
export const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });

/* ── Admin auth ──
   One password (env ADMIN_PASSWORD). A session token is "<expiry>.<hmac>", signed with a
   key derived from the password, so changing the password logs every device out.   */
const SESSION_DAYS = 30;

function signingKey() {
  const pw = process.env.ADMIN_PASSWORD;
  if (!pw) throw new Error('ADMIN_PASSWORD is not set');
  return createHash('sha256').update('jhf-admin:' + pw).digest();
}

const sign = (exp) => createHmac('sha256', signingKey()).update(String(exp)).digest('base64url');

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function checkPassword(pw) {
  const real = process.env.ADMIN_PASSWORD;
  if (!real || typeof pw !== 'string') return false;
  // hash both sides so lengths always match and comparison is constant-time
  const h = (s) => createHash('sha256').update(s).digest('hex');
  return safeEqual(h(pw), h(real));
}

export function issueToken() {
  const exp = Date.now() + SESSION_DAYS * 864e5;
  return exp + '.' + sign(exp);
}

export function isAuthed(req) {
  const m = /^Bearer (\d+)\.([\w-]+)$/.exec(req.headers.get('authorization') || '');
  if (!m) return false;
  const exp = Number(m[1]);
  if (!(exp > Date.now())) return false;
  try { return safeEqual(sign(exp), m[2]); } catch { return false; }
}

/* ── Content validation ──
   Everything the admin saves goes through here, so the public site and checkout can
   trust the shape: strings are strings, prices are numbers, ids are unique slugs.   */
const str = (v, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const strList = (v, max = 30) => (Array.isArray(v) ? v.map((x) => str(x, 120)).filter(Boolean).slice(0, max) : []);
const bool = (v, dflt = true) => (typeof v === 'boolean' ? v : dflt);
const BILLING = ['once', 'week', 'month', 'year'];

export function price(v) {
  if (v === null || v === undefined || v === '') return null;
  const digits = typeof v === 'number' ? null : String(v).replace(/[^\d.]/g, '');
  if (digits === '') return null;
  const n = typeof v === 'number' ? v : Number(digits);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
}

function slugify(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
}

function uniqueIds(list, base) {
  const seen = new Set();
  return list.map((item, i) => {
    let id = slugify(item.id) || slugify(base(item)) || 'item-' + (i + 1);
    let n = 2;
    while (seen.has(id)) id = (slugify(item.id) || slugify(base(item)) || 'item') + '-' + n++;
    seen.add(id);
    return { ...item, id };
  });
}

// Photos may only point at our own images or uploads, or an https URL.
function imageUrl(v) {
  const s = str(v, 400);
  return /^(\/images\/|\/media\/|https:\/\/)[^"'<>\s]*$/.test(s) ? s : '';
}

function linkUrl(v) {
  const s = str(v, 400);
  return /^https:\/\/[^"'<>\s]+$/.test(s) ? s : '';
}

export function normalize(c) {
  c = c && typeof c === 'object' ? c : {};
  const hero = c.hero || {}, about = c.about || {}, pricing = c.pricing || {}, shop = c.shop || {};
  const contact = c.contact || {}, payments = c.payments || {};

  const categories = uniqueIds((Array.isArray(pricing.categories) ? pricing.categories : []).slice(0, 12), (x) => x.name)
    .map((cat) => ({
      id: cat.id,
      name: str(cat.name, 60) || 'Untitled',
      packages: uniqueIds((Array.isArray(cat.packages) ? cat.packages : []).slice(0, 20), (x) => x.name).map((p) => ({
        id: p.id,
        name: str(p.name, 120) || 'Untitled package',
        description: str(p.description, 600),
        tags: strList(p.tags, 10),
        options: uniqueIds((Array.isArray(p.options) ? p.options : []).slice(0, 12), (x) => x.label).map((o) => ({
          id: o.id,
          label: str(o.label, 60) || 'Option',
          price: price(o.price),
          billing: BILLING.includes(o.billing) ? o.billing : 'once',
          badge: str(o.badge, 40),
          available: bool(o.available),
        })),
      })),
    }));

  const items = uniqueIds((Array.isArray(shop.items) ? shop.items : []).slice(0, 60), (x) => x.name).map((it) => ({
    id: it.id,
    name: str(it.name, 80) || 'Untitled item',
    description: str(it.description, 400),
    price: price(it.price),
    image: imageUrl(it.image),
    sizes: strList(it.sizes, 15),
    available: bool(it.available),
  }));

  return {
    hero: { chip: str(hero.chip, 120), tagline: str(hero.tagline, 120) },
    ticker: strList(c.ticker, 20),
    about: {
      photo: imageUrl(about.photo),
      bio: str(about.bio, 2000),
      highlights: strList(about.highlights, 10),
    },
    gallery: (Array.isArray(c.gallery) ? c.gallery : [])
      .map((g) => ({ src: imageUrl(g && g.src), alt: str(g && g.alt, 160) }))
      .filter((g) => g.src)
      .slice(0, 12),
    pricing: { title: str(pricing.title, 60), subtitle: str(pricing.subtitle, 200), categories },
    shop: {
      title: str(shop.title, 60),
      subtitle: str(shop.subtitle, 200),
      note: str(shop.note, 300),
      shipping: price(shop.shipping) || 0,
      items,
    },
    contact: {
      email: /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(str(contact.email, 200)) ? str(contact.email, 200) : '',
      phone: str(contact.phone, 40),
      instagram: linkUrl(contact.instagram),
      tiktok: linkUrl(contact.tiktok),
      youtube: linkUrl(contact.youtube),
      referral: str(contact.referral, 400),
    },
    payments: { enabled: bool(payments.enabled) },
  };
}
