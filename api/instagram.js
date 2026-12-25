// GET /api/instagram?url=<instagram post / reel / tv link>
// Returns the public media of one post: [{ type: 'video'|'image', url, thumb, width, height }]
// Public posts only, no login, nothing stored.

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const APP_ID = '936619743392459';

function shortcodeOf(input) {
  const m = String(input || '').match(/instagram\.com\/(?:[A-Za-z0-9_.]+\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]{5,})/i);
  return m ? m[1] : /^[A-Za-z0-9_-]{6,}$/.test(input || '') ? input : null;
}

function fromGraph(node) {
  if (!node) return null;
  const one = (n) => n.is_video
    ? { type: 'video', url: n.video_url, thumb: n.display_url, width: n.dimensions?.width, height: n.dimensions?.height }
    : { type: 'image', url: bestImage(n), thumb: n.display_url, width: n.dimensions?.width, height: n.dimensions?.height };
  const kids = node.edge_sidecar_to_children?.edges?.map((e) => one(e.node));
  return {
    owner: node.owner?.username || null,
    caption: node.edge_media_to_caption?.edges?.[0]?.node?.text || '',
    items: kids && kids.length ? kids : [one(node)],
  };
}
function bestImage(n) {
  const r = n.display_resources;
  return r && r.length ? r[r.length - 1].src : n.display_url;
}

async function viaGraphQL(sc) {
  const body = new URLSearchParams({
    variables: JSON.stringify({ shortcode: sc, fetch_tagged_user_count: null, hoisted_comment_id: null, hoisted_reply_id: null }),
    doc_id: '8845758582119845',
    lsd: 'AVqbxe3J_YA',
  });
  const r = await fetch('https://www.instagram.com/graphql/query', {
    method: 'POST',
    headers: {
      'User-Agent': UA, 'X-IG-App-ID': APP_ID, 'X-FB-LSD': 'AVqbxe3J_YA', 'X-ASBD-ID': '129477',
      'Content-Type': 'application/x-www-form-urlencoded', 'Sec-Fetch-Site': 'same-origin',
      Referer: `https://www.instagram.com/p/${sc}/`, Origin: 'https://www.instagram.com',
    },
    body,
  });
  if (!r.ok) throw new Error('graphql ' + r.status);
  const j = await r.json();
  return fromGraph(j?.data?.xdt_shortcode_media || j?.data?.shortcode_media);
}

async function viaEmbed(sc) {
  const r = await fetch(`https://www.instagram.com/p/${sc}/embed/captioned/`, { headers: { 'User-Agent': UA, Accept: 'text/html' } });
  if (!r.ok) throw new Error('embed ' + r.status);
  const html = await r.text();
  // newer embeds carry the full media JSON in a script string
  const ctx = html.match(/"contextJSON":"((?:\\.|[^"\\])*)"/);
  if (ctx) {
    try {
      const data = JSON.parse(JSON.parse('"' + ctx[1] + '"'));
      const res = fromGraph(data?.context?.media || data?.gql_data?.shortcode_media);
      if (res) return res;
    } catch {}
  }
  const unesc = (s) => s.replace(/\\u0026/g, '&').replace(/\\\//g, '/').replace(/&amp;/g, '&');
  const vid = html.match(/"video_url":"([^"]+)"/);
  const img = html.match(/class="EmbeddedMediaImage"[^>]*src="([^"]+)"/) || html.match(/"display_url":"([^"]+)"/);
  const owner = html.match(/class="UsernameText"[^>]*>([^<]+)</);
  if (vid) return { owner: owner?.[1] || null, caption: '', items: [{ type: 'video', url: unesc(vid[1]), thumb: img ? unesc(img[1]) : null }] };
  if (img) return { owner: owner?.[1] || null, caption: '', items: [{ type: 'image', url: unesc(img[1]), thumb: unesc(img[1]) }] };
  return null;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const sc = shortcodeOf(req.query.url);
  if (req.query.debug === 'embed' && sc) {
    const r = await fetch(`https://www.instagram.com/p/${sc}/embed/captioned/`, { headers: { 'User-Agent': UA, Accept: 'text/html' } });
    const h = await r.text();
    return res.status(200).json({ status: r.status, len: h.length, keys: ['contextJSON','video_url','display_url','EmbeddedMediaImage','gql_data','shortcode_media','video_versions','image_versions2','.mp4','scontent','<title>','login','xdt_api__v1__media__shortcode__web_info','"media"'].map(k=>[k,h.indexOf(k)]), sample: h.slice(Math.max(0,h.indexOf('video_versions')-300), h.indexOf('video_versions')+700), title: (h.match(/<title>[^<]*/)||[''])[0] });
  }
  if (!sc) return res.status(400).json({ error: 'Paste a link to an Instagram post, reel or video.' });
  const errors = [];
  for (const f of [viaGraphQL, viaEmbed]) {
    try {
      const out = await f(sc);
      if (out && out.items?.length && out.items.every((i) => i.url)) return res.status(200).json({ shortcode: sc, ...out });
    } catch (e) { errors.push(e.message); }
  }
  res.status(404).json({ error: 'Could not get this post. It may be private, removed, age-restricted, or Instagram is limiting requests — try again in a minute.', detail: errors });
};
