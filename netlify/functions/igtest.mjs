// Test only: can this host reach a public Instagram post without login?
// GET /.netlify/functions/igtest?sc=<shortcode>
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export default async (req) => {
  const sc = new URL(req.url).searchParams.get('sc') || 'CUpgRiSNbLS';
  const out = { host: 'netlify', sc };
  try {
    const body = new URLSearchParams({ variables: JSON.stringify({ shortcode: sc, fetch_tagged_user_count: null, hoisted_comment_id: null, hoisted_reply_id: null }), doc_id: '8845758582119845', lsd: 'AVqbxe3J_YA' });
    const r = await fetch('https://www.instagram.com/graphql/query', { method: 'POST', body, headers: { 'User-Agent': UA, 'X-IG-App-ID': '936619743392459', 'X-FB-LSD': 'AVqbxe3J_YA', 'X-ASBD-ID': '129477', 'Content-Type': 'application/x-www-form-urlencoded', Referer: `https://www.instagram.com/p/${sc}/`, Origin: 'https://www.instagram.com' } });
    const t = await r.text();
    out.graphql = { status: r.status, hasMedia: t.includes('xdt_shortcode_media') && !t.includes('"xdt_shortcode_media":null'), videoUrl: t.includes('video_url'), len: t.length };
  } catch (e) { out.graphql = String(e); }
  try {
    const r = await fetch(`https://www.instagram.com/p/${sc}/embed/captioned/`, { headers: { 'User-Agent': UA } });
    const t = await r.text();
    out.embed = { status: r.status, len: t.length, media: /EmbeddedMediaImage|video_url|display_url/.test(t) };
  } catch (e) { out.embed = String(e); }
  return Response.json(out, { headers: { 'Cache-Control': 'no-store' } });
};
