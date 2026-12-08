import Stripe from 'stripe';
import { createHash } from 'node:crypto';
import {
  siteStore, privateStore, mediaStore, loadContent, getStripeKey, normalize,
  json, checkPassword, setOwnerPassword, issueToken, isAuthed,
} from '../lib/shared.mjs';

const HISTORY_KEEP = 20;
const MAX_UPLOAD = 8 * 1024 * 1024;
const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

export default async (req, context) => {
  const action = context.params.action;

  if (!process.env.ADMIN_PASSWORD) return json({ error: 'Admin is not set up yet (ADMIN_PASSWORD missing).' }, 503);

  if (action === 'login' && req.method === 'POST') {
    const { password } = await req.json().catch(() => ({}));
    if (!(await checkPassword(password))) {
      await new Promise((r) => setTimeout(r, 1200)); // slow down guessing
      return json({ error: 'Wrong password' }, 401);
    }
    return json({ token: await issueToken() });
  }

  if (!(await isAuthed(req))) return json({ error: 'Please log in again' }, 401);

  switch (`${req.method} ${action}`) {
    case 'GET content':
      return json({ content: await loadContent(), stripe: await stripeStatus() });

    case 'PUT content': {
      const body = await req.json().catch(() => null);
      if (!body || !body.content) return json({ error: 'Nothing to save' }, 400);
      const content = normalize(body.content);
      const store = siteStore();
      await store.setJSON('history/' + new Date().toISOString(), await loadContent());
      await store.setJSON('content', content);
      await pruneHistory(store);
      return json({ ok: true, content });
    }

    case 'GET history': {
      const { blobs } = await siteStore().list({ prefix: 'history/' });
      const versions = blobs.map((b) => b.key.slice(8)).sort().reverse();
      return json({ versions });
    }

    case 'POST restore': {
      const { version } = await req.json().catch(() => ({}));
      const store = siteStore();
      const old = version && (await store.get('history/' + version, { type: 'json' }));
      if (!old) return json({ error: 'That version no longer exists' }, 404);
      await store.setJSON('history/' + new Date().toISOString(), await loadContent());
      const content = normalize(old);
      await store.setJSON('content', content);
      await pruneHistory(store);
      return json({ ok: true, content });
    }

    case 'POST upload': {
      const type = (req.headers.get('content-type') || '').split(';')[0];
      const ext = IMAGE_TYPES[type];
      if (!ext) return json({ error: 'Please upload a JPG, PNG, WebP or GIF image' }, 415);
      const data = await req.arrayBuffer();
      if (!data.byteLength) return json({ error: 'Empty file' }, 400);
      if (data.byteLength > MAX_UPLOAD) return json({ error: 'Image is too large (max 8 MB)' }, 413);
      const key = createHash('sha256').update(Buffer.from(data)).digest('hex').slice(0, 24) + '.' + ext;
      await mediaStore().set(key, data, { metadata: { contentType: type } });
      return json({ url: '/media/' + key });
    }

    case 'POST stripe': {
      const { secretKey } = await req.json().catch(() => ({}));
      const k = String(secretKey || '').trim();
      if (!/^(sk|rk)_(live|test)_[A-Za-z0-9]+$/.test(k)) {
        return json({ error: 'That does not look like a Stripe secret key. It should start with sk_live_ or rk_live_.' }, 400);
      }
      const check = await verifyStripeKey(k);
      if (check.error) return json({ error: check.error }, 400);
      await privateStore().setJSON('stripe', { secretKey: k, account: check.account, connectedAt: new Date().toISOString() });
      return json({ ok: true, stripe: await stripeStatus() });
    }

    case 'POST password': {
      const { current, next } = await req.json().catch(() => ({}));
      if (!(await checkPassword(current))) {
        await new Promise((r) => setTimeout(r, 1200));
        return json({ error: 'Your current password is not right' }, 400);
      }
      if (typeof next !== 'string' || next.length < 8) return json({ error: 'The new password needs at least 8 characters' }, 400);
      if (next.length > 200) return json({ error: 'That password is too long' }, 400);
      await setOwnerPassword(next);
      // every other device is now logged out; keep this one logged in
      return json({ ok: true, token: await issueToken() });
    }

    case 'DELETE stripe':
      await privateStore().delete('stripe');
      return json({ ok: true, stripe: await stripeStatus() });

    default:
      return json({ error: 'Not found' }, 404);
  }
};

async function pruneHistory(store) {
  const { blobs } = await store.list({ prefix: 'history/' });
  const keys = blobs.map((b) => b.key).sort();
  await Promise.all(keys.slice(0, Math.max(0, keys.length - HISTORY_KEEP)).map((k) => store.delete(k)));
}

async function stripeStatus() {
  const s = await getStripeKey();
  if (!s) return { connected: false };
  return {
    connected: true,
    source: s.source, // 'env' means it is set in Netlify and cannot be changed from the admin
    live: /_live_/.test(s.secretKey),
    last4: s.secretKey.slice(-4),
    account: s.account || null,
    connectedAt: s.connectedAt || null,
  };
}

// The key must be able to create Checkout Sessions. Reading the account name is a bonus.
async function verifyStripeKey(k) {
  const stripe = new Stripe(k);
  try {
    await stripe.checkout.sessions.list({ limit: 1 });
  } catch (err) {
    if (err.type === 'StripeAuthenticationError') return { error: 'Stripe rejected that key. Copy it again from the Stripe dashboard.' };
    if (err.type === 'StripePermissionError') return { error: 'That key is missing the "Checkout Sessions: Write" permission.' };
    return { error: 'Could not reach Stripe: ' + err.message };
  }
  let account = null;
  try {
    const a = await stripe.accounts.retrieve();
    account = (a.settings && a.settings.dashboard && a.settings.dashboard.display_name)
      || (a.business_profile && a.business_profile.name) || a.email || a.id;
  } catch { /* restricted keys may not read the account; that is fine */ }
  return { account };
}

export const config = { path: '/api/admin/:action' };
