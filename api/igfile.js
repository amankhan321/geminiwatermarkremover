// GET /api/igfile?u=<instagram cdn url>&name=<file name>[&inline=1]
// Streams a file from Instagram's CDN with a download name. Only Instagram/Facebook CDN hosts are allowed.
const { Readable } = require('stream');
const OK = /(^|\.)(cdninstagram\.com|fbcdn\.net)$/i;

module.exports = async (req, res) => {
  let u;
  try { u = new URL(String(req.query.u || '')); } catch { return res.status(400).send('bad url'); }
  if (u.protocol !== 'https:' || !OK.test(u.hostname)) return res.status(400).send('host not allowed');
  const name = String(req.query.name || 'instagram').replace(/[^\w.\- ]+/g, '_').slice(0, 120);
  const up = await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.instagram.com/' } });
  if (!up.ok || !up.body) return res.status(502).send('upstream ' + up.status);
  res.setHeader('Content-Type', up.headers.get('content-type') || 'application/octet-stream');
  const len = up.headers.get('content-length'); if (len) res.setHeader('Content-Length', len);
  res.setHeader('Content-Disposition', `${req.query.inline ? 'inline' : 'attachment'}; filename="${name}"`);
  res.setHeader('Cache-Control', 'public, max-age=3600');
  Readable.fromWeb(up.body).pipe(res);
};
