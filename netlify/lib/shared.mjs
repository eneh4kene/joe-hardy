import { getStore } from '@netlify/blobs';
import { createHmac, createHash, timingSafeEqual, scryptSync, randomBytes } from 'node:crypto';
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
   Two passwords can log in:
   • the owner's own password, set from the admin and stored as a scrypt hash in the
     private store (so nobody, including the developer, can read it back), and
   • the recovery password in env ADMIN_PASSWORD, which only the developer knows.
   A session token is "<expiry>.<hmac>". The signing key is derived from both, so changing
   either password logs every device out.                                              */
const SESSION_DAYS = 30;

async function ownerPassword() {
  return (await privateStore().get('admin-password', { type: 'json' })) || null;
}

async function signingKey() {
  const pw = process.env.ADMIN_PASSWORD;
  if (!pw) throw new Error('ADMIN_PASSWORD is not set');
  const owner = await ownerPassword();
  return createHash('sha256').update('jhf-admin:' + pw + ':' + (owner ? owner.hash : '')).digest();
}

const sign = async (exp) => createHmac('sha256', await signingKey()).update(String(exp)).digest('base64url');

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

const hashWith = (pw, salt) => scryptSync(pw, salt, 32).toString('hex');

/* Returns 'owner', 'recovery' or null. */
export async function checkPassword(pw) {
  if (typeof pw !== 'string' || !pw) return null;
  const owner = await ownerPassword();
  if (owner && safeEqual(hashWith(pw, owner.salt), owner.hash)) return 'owner';
  const real = process.env.ADMIN_PASSWORD;
  // hash both sides so lengths always match and comparison is constant-time
  const h = (x) => createHash('sha256').update(x).digest('hex');
  if (real && safeEqual(h(pw), h(real))) return 'recovery';
  return null;
}

export async function setOwnerPassword(pw) {
  const salt = randomBytes(16).toString('hex');
  await privateStore().setJSON('admin-password', { salt, hash: hashWith(pw, salt), changedAt: new Date().toISOString() });
}

export async function issueToken() {
  const exp = Date.now() + SESSION_DAYS * 864e5;
  return exp + '.' + (await sign(exp));
}

export async function isAuthed(req) {
  const m = /^Bearer (\d+)\.([\w-]+)$/.exec(req.headers.get('authorization') || '');
  if (!m) return false;
  const exp = Number(m[1]);
  if (!(exp > Date.now())) return false;
  try { return safeEqual(await sign(exp), m[2]); } catch { return false; }
}

/* ── Content validation ──
   Everything the admin saves goes through here, so the public site and checkout can
   trust the shape: strings are strings, prices are numbers, ids are unique slugs.   */
const str = (v, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const strList = (v, max = 30) => (Array.isArray(v) ? v.map((x) => str(x, 120)).filter(Boolean).slice(0, max) : []);
const bool = (v, dflt = true) => (typeof v === 'boolean' ? v : dflt);
const BILLING = ['once', 'week', 'month', 'quarter', 'year'];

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

// Testimonial videos: a YouTube or Vimeo link, or a direct https link to an .mp4/.webm/.mov file.
function videoLink(v) {
  const s = linkUrl(v);
  if (!s) return '';
  let u;
  try { u = new URL(s); } catch { return ''; }
  const host = u.hostname.replace(/^www\./, '');
  const known = ['youtube.com', 'm.youtube.com', 'youtu.be', 'youtube-nocookie.com', 'vimeo.com'].includes(host);
  return known || /\.(mp4|webm|mov)$/i.test(u.pathname) ? s : '';
}

export function youtubeId(v) {
  let u;
  try { u = new URL(String(v || '').trim()); } catch { return ''; }
  const host = u.hostname.replace(/^www\./, '');
  let id = '';
  if (host === 'youtu.be') id = u.pathname.slice(1);
  else if (host === 'youtube.com' || host === 'm.youtube.com') id = u.searchParams.get('v') || (u.pathname.match(/^\/(?:shorts|embed|live)\/([^/?]+)/) || [])[1] || '';
  return /^[\w-]{6,20}$/.test(id) ? id : '';
}

export function normalize(c) {
  c = c && typeof c === 'object' ? c : {};
  const hero = c.hero || {}, about = c.about || {}, pricing = c.pricing || {}, shop = c.shop || {};
  const contact = c.contact || {}, payments = c.payments || {}, results = c.results || {};
  const yt = c.youtube && typeof c.youtube === 'object' ? c.youtube : seed.youtube || {};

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

  const items = uniqueIds((Array.isArray(shop.items) ? shop.items : []).slice(0, 60), (x) => x.name).map((it) => {
    // Several photos per product. `image` stays as the first one for older content.
    const images = [...(Array.isArray(it.images) ? it.images : []), ...(it.images ? [] : [it.image])]
      .map(imageUrl).filter(Boolean).slice(0, 8);
    return {
    id: it.id,
    name: str(it.name, 80) || 'Untitled item',
    description: str(it.description, 400),
    price: price(it.price),
    images,
    image: images[0] || '',
    sizes: strList(it.sizes, 15),
    available: bool(it.available),
    };
  });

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
    youtube: {
      enabled: bool(yt.enabled),
      title: str(yt.title, 60),
      subtitle: str(yt.subtitle, 200),
      channelId: /^UC[\w-]{22}$/.test(str(yt.channelId, 40)) ? str(yt.channelId, 40) : '',
      max: [3, 6, 9, 12].includes(Number(yt.max)) ? Number(yt.max) : 6,
      auto: bool(yt.auto),
      filter: str(yt.filter, 200),
      picks: (Array.isArray(yt.picks) ? yt.picks : []).slice(0, 30)
        .map((p) => ({ url: str(p && p.url, 300) }))
        .filter((p) => youtubeId(p.url)),
    },
    results: {
      title: str(results.title, 60),
      subtitle: str(results.subtitle, 200),
      items: uniqueIds((Array.isArray(results.items) ? results.items : []).slice(0, 30), (x) => x.name).map((r) => ({
        id: r.id,
        name: str(r.name, 80),
        detail: str(r.detail, 120),
        quote: str(r.quote, 700),
        video: videoLink(r.video),
        before: imageUrl(r.before),
        after: imageUrl(r.after),
        visible: bool(r.visible),
      })).filter((r) => r.name || r.quote || r.before || r.after || r.video),
    },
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
