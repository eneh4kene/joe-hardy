import Stripe from 'stripe';
import { getStripeKey, privateStore, json } from '../lib/shared.mjs';

/* Emails Joe once for every successful order.

   Two things call this, and whichever arrives first sends the email:
   • Stripe's webhook (checkout.session.completed / async_payment_succeeded). This is
     the reliable path: it fires even if the customer closes the tab after paying.
   • The site itself, when the customer lands back on /?checkout=success.

   Nothing in the request is trusted: we only take the session id from it and then
   fetch the session from Stripe with our own key, so a forged call can't fake an order.
   Each session is claimed in the blob store first, so it is never emailed twice.

   Env: RESEND_API_KEY (required), ALERT_EMAIL (default fitflexcity@gmail.com),
        ALERT_FROM (default "Joe Hardy Fitness <onboarding@resend.dev>").            */

const TO = () => process.env.ALERT_EMAIL || 'fitflexcity@gmail.com';
const FROM = () => process.env.ALERT_FROM || 'Joe Hardy Fitness <onboarding@resend.dev>';

export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  let body;
  try { body = await req.json(); } catch { return json({ error: 'Bad request' }, 400); }

  // Webhook event → data.object.id ; site → session_id
  const id = body?.data?.object?.object === 'checkout.session' ? body.data.object.id : body?.session_id;
  if (typeof id !== 'string' || !/^cs_(live|test)_[A-Za-z0-9]+$/.test(id)) return json({ ok: true, skipped: 'no session' });

  const key = await getStripeKey();
  if (!key) return json({ error: 'Stripe not connected' }, 503);
  const stripe = new Stripe(key.secretKey);

  let session, items;
  try {
    session = await stripe.checkout.sessions.retrieve(id);
    items = (await stripe.checkout.sessions.listLineItems(id, { limit: 20 })).data;
  } catch (err) {
    console.error('order-alert: could not load session', err.message);
    return json({ ok: true, skipped: 'unknown session' });
  }
  if (session.status !== 'complete' || !['paid', 'no_payment_required'].includes(session.payment_status)) {
    return json({ ok: true, skipped: 'not paid yet' });
  }

  if (!process.env.RESEND_API_KEY) {
    console.error('order-alert: RESEND_API_KEY is not set');
    return json({ error: 'Email not configured' }, 503);
  }

  // Claim the session so the webhook and the browser can't both send it.
  const store = privateStore();
  const claim = await store.set('alerts/' + id, new Date().toISOString(), { onlyIfNew: true });
  if (claim && claim.modified === false) return json({ ok: true, skipped: 'already sent' });

  try {
    const { subject, html, text } = render(session, items);
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({
        from: FROM(),
        to: [TO()],
        subject,
        html,
        text,
        ...(session.customer_details?.email ? { reply_to: session.customer_details.email } : {}),
      }),
    });
    if (!r.ok) throw new Error('Resend ' + r.status + ': ' + (await r.text()).slice(0, 300));
    return json({ ok: true, sent: true });
  } catch (err) {
    // Release the claim so Stripe's webhook retry can try again.
    await store.delete('alerts/' + id).catch(() => {});
    console.error('order-alert: send failed', err.message);
    return json({ error: 'Send failed' }, 502);
  }
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const gbp = (pence) => '£' + (Number(pence || 0) / 100).toFixed(2).replace(/\.00$/, '');

function render(s, items) {
  const isShop = s.metadata?.kind === 'shop';
  const c = s.customer_details || {};
  const ship = s.collected_information?.shipping_details || s.shipping_details;
  const sizes = (s.custom_fields || [])
    .filter((f) => f.dropdown?.value)
    .map((f) => f.dropdown.options?.find((o) => o.value === f.dropdown.value)?.label || f.dropdown.value);

  const what = items.map((li) => (li.quantity > 1 ? li.quantity + ' × ' : '') + li.description).join(', ') || 'Order';
  const recurring = s.mode === 'subscription';

  const rows = [
    ['Item', what],
    ...(sizes.length ? [['Size', sizes.join(', ')]] : []),
    ['Paid', gbp(s.amount_total) + (recurring ? ' (subscription — renews automatically)' : '')],
    ['Name', c.name],
    ['Email', c.email],
    ['Phone', c.phone],
  ];
  if (ship?.address) {
    const a = ship.address;
    rows.push(['Deliver to', [ship.name, a.line1, a.line2, a.city, a.state, a.postal_code].filter(Boolean).join(', ')]);
  }
  if (s.total_details?.amount_discount) rows.push(['Discount', gbp(s.total_details.amount_discount)]);

  const subject = (isShop ? '🛍️ New merch order: ' : '💪 New booking: ') + what + ' — ' + gbp(s.amount_total) + (c.name ? ' from ' + c.name : '');
  const dash = 'https://dashboard.stripe.com/' + (s.livemode ? '' : 'test/') + 'payments';
  const next = isShop ? 'Post the order to the address above.' : 'Get in touch with them to book the first session.';

  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:520px;margin:auto;color:#111">
  <h2 style="margin:0 0 4px">${isShop ? 'New merch order 🛍️' : 'New booking 💪'}</h2>
  <p style="margin:0 0 16px;color:#555">Someone just paid on joehardyfitness.com. ${esc(next)}</p>
  <table style="border-collapse:collapse;width:100%">${rows
    .filter(([, v]) => v)
    .map(([k, v]) => `<tr><td style="padding:8px 12px 8px 0;color:#777;vertical-align:top;white-space:nowrap">${esc(k)}</td><td style="padding:8px 0;font-weight:600">${esc(v)}</td></tr>`)
    .join('')}</table>
  <p style="margin:20px 0 0"><a href="${dash}" style="color:#b8860b">Open Stripe payments →</a></p>
  <p style="color:#999;font-size:12px">Hit reply to email the customer directly.</p>
</div>`;
  const text = rows.filter(([, v]) => v).map(([k, v]) => k + ': ' + v).join('\n') + '\n\n' + next + '\n' + dash;
  return { subject, html, text };
}

export const config = { path: '/api/order-alert' };
