import { mediaStore } from '../lib/shared.mjs';

// Public: serves photos uploaded through the admin. Keys are content-addressed, so cache forever.
export default async (req, context) => {
  const key = context.params.key;
  if (!/^[\w.-]+$/.test(key)) return new Response('Not found', { status: 404 });
  const res = await mediaStore().getWithMetadata(key, { type: 'arrayBuffer' });
  if (!res) return new Response('Not found', { status: 404 });
  return new Response(res.data, {
    headers: {
      'content-type': res.metadata.contentType || 'image/jpeg',
      'cache-control': 'public, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
    },
  });
};

export const config = { path: '/media/:key' };
