import { loadContent, getStripeKey, json } from '../lib/shared.mjs';

// Public: the live site content. `checkout` tells the page whether "Book Now" should go to Stripe.
export default async () => {
  const content = await loadContent();
  const stripe = await getStripeKey();
  return json({ ...content, checkout: !!(content.payments.enabled && stripe) }, 200, {
    'cache-control': 'public, max-age=0, must-revalidate',
  });
};

export const config = { path: '/api/content' };
