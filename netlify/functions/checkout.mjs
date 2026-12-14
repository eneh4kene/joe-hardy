import Stripe from 'stripe';
import { loadContent, getStripeKey, json } from '../lib/shared.mjs';

/* Public: start a Stripe Checkout for a pricing option or a shop item.
   The browser only says WHICH thing; the amount always comes from the saved content,
   so whatever price is in the admin is exactly what Stripe charges.               */
export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  let body;
  try { body = await req.json(); } catch { return json({ error: 'Bad request' }, 400); }

  const content = await loadContent();
  const key = await getStripeKey();
  if (!content.payments.enabled || !key) return json({ error: 'Online payment is not available' }, 503);

  const origin = new URL(req.url).origin;
  const params = {
    success_url: origin + '/?checkout=success&session_id={CHECKOUT_SESSION_ID}',
    cancel_url: origin + '/?checkout=cancelled',
    phone_number_collection: { enabled: true },
    allow_promotion_codes: true,
  };

  if (body.type === 'package') {
    const cat = content.pricing.categories.find((c) => c.id === body.category);
    const pkg = cat && cat.packages.find((p) => p.id === body.package);
    const opt = pkg && pkg.options.find((o) => o.id === body.option);
    if (!opt || !opt.available || !opt.price) return json({ error: 'That package is not available' }, 404);

    const priceData = {
      currency: 'gbp',
      unit_amount: Math.round(opt.price * 100),
      product_data: { name: `${pkg.name} — ${opt.label}`, description: cat.name },
    };
    if (opt.billing !== 'once') priceData.recurring = opt.billing === 'quarter' ? { interval: 'month', interval_count: 3 } : { interval: opt.billing };

    Object.assign(params, {
      mode: opt.billing === 'once' ? 'payment' : 'subscription',
      line_items: [{ price_data: priceData, quantity: 1 }],
      metadata: { kind: 'package', category: cat.name, package: pkg.name, option: opt.label },
    });
    if (opt.billing === 'once') params.customer_creation = 'always';
  } else if (body.type === 'shop') {
    const item = content.shop.items.find((i) => i.id === body.item);
    if (!item || !item.available || !item.price) return json({ error: 'That item is not available' }, 404);

    Object.assign(params, {
      mode: 'payment',
      customer_creation: 'always',
      line_items: [{
        price_data: {
          currency: 'gbp',
          unit_amount: Math.round(item.price * 100),
          product_data: { name: item.name, ...(item.images.length ? { images: item.images.map((u) => (u.startsWith('/') ? origin + u : u)) } : {}) },
        },
        quantity: 1,
        adjustable_quantity: { enabled: true, minimum: 1, maximum: 10 },
      }],
      shipping_address_collection: { allowed_countries: ['GB'] },
      metadata: { kind: 'shop', item: item.name },
    });
    if (item.sizes.length) {
      params.custom_fields = [{
        key: 'size',
        label: { type: 'custom', custom: 'Size' },
        type: 'dropdown',
        dropdown: {
          // Stripe wants alphanumeric values; the label is what the customer sees.
          options: item.sizes.map((s, i) => ({ label: s, value: (s.replace(/[^a-zA-Z0-9]/g, '') || 'size') + i })),
        },
      }];
    }
    if (content.shop.shipping > 0) {
      params.shipping_options = [{
        shipping_rate_data: {
          display_name: 'UK delivery',
          type: 'fixed_amount',
          fixed_amount: { amount: Math.round(content.shop.shipping * 100), currency: 'gbp' },
        },
      }];
    }
  } else {
    return json({ error: 'Bad request' }, 400);
  }

  try {
    const session = await new Stripe(key.secretKey).checkout.sessions.create(params);
    return json({ url: session.url });
  } catch (err) {
    console.error('Stripe checkout failed:', err.message);
    return json({ error: 'Could not start checkout. Please try again or contact Joe directly.' }, 502);
  }
};

export const config = { path: '/api/checkout' };
