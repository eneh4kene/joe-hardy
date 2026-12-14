import { loadContent, youtubeId, json } from '../lib/shared.mjs';

/* Public: the list of YouTube videos to show on the page.
   Hand-picked videos come first (in Joe's order), then the channel's newest uploads fill the
   remaining spots if "auto" is on. The newest uploads come from the channel's public RSS feed,
   so no API key is needed. Optionally only videos whose title has one of the filter words.   */
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

async function title(id) {
  try {
    const r = await fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + id));
    return r.ok ? String((await r.json()).title || '') : '';
  } catch { return ''; }
}

async function latest(channelId) {
  try {
    const r = await fetch('https://www.youtube.com/feeds/videos.xml?channel_id=' + channelId);
    if (!r.ok) return [];
    const xml = await r.text();
    return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m) => ({
      id: (m[1].match(/<yt:videoId>([\w-]+)</) || [])[1],
      title: decode((m[1].match(/<title>([\s\S]*?)<\/title>/) || [])[1] || ''),
    })).filter((v) => v.id);
  } catch { return []; }
}

export default async () => {
  const { youtube: yt } = await loadContent();
  if (!yt.enabled) return json({ videos: [] });

  const seen = new Set();
  const videos = [];
  const picked = [...new Set(yt.picks.map((p) => youtubeId(p.url)).filter(Boolean))];
  const titles = await Promise.all(picked.map(title));
  picked.forEach((id, i) => { seen.add(id); videos.push({ id, title: titles[i] }); });

  if (yt.auto && yt.channelId && videos.length < yt.max) {
    const words = yt.filter.split(',').map((w) => w.trim().toLowerCase()).filter(Boolean);
    for (const v of await latest(yt.channelId)) {
      if (videos.length >= yt.max) break;
      if (seen.has(v.id)) continue;
      if (words.length && !words.some((w) => v.title.toLowerCase().includes(w))) continue;
      seen.add(v.id);
      videos.push(v);
    }
  }
  return json({ videos: videos.slice(0, yt.max) }, 200, { 'cache-control': 'public, max-age=300' });
};

export const config = { path: '/api/youtube' };
