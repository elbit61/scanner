// Cloudflare Worker: розпізнає продукт за фото й готує інструкцію з користування.
// Ключ API зберігається в налаштуваннях Worker (секрет), а не в цьому коді.
const MODEL = 'claude-sonnet-5-5';

const ID_PROMPT = `You are reading a photo of a cosmetic or personal-care product: a tube, bottle, jar, sample sachet or its packaging.
Identify only what is actually printed on it or clearly visible. Never invent a name that you cannot see.
Reply with ONLY a JSON object, no markdown and no extra text:
{"name": "product name as printed, or empty string",
 "brand": "brand as printed, or empty string",
 "type": "short product type in Ukrainian, e.g. крем для рук, or empty string",
 "volume": "volume or weight if visible, or empty string",
 "confidence": "high" | "medium" | "low"}
Use "low" if the text is unreadable, partly hidden, or you are guessing.`;

const GUIDE_PROMPT = `You help a person use personal-care products safely. You get a product name, brand and type, and sometimes a photo of the packaging or label.
Reply with ONLY a JSON object, no markdown and no extra text:
{"label": {"readable": true or false, "how_to_use": [], "when_to_use": [], "when_not_to_use": [], "warnings": [], "after_opening": ""},
 "general": {"when_to_use": [], "when_not_to_use": [], "tips": []}}
Rules:
- "label": include ONLY what is actually printed in the photo (directions, warnings, period-after-opening symbol). Paraphrase it as short points in Ukrainian. If there is no photo, the text is unreadable, or it contains no directions, set "readable" to false and leave the arrays empty. Never fill "label" from your own knowledge.
- "general": widely accepted, conservative guidance for this TYPE of product, not claims about this specific brand. Short points in Ukrainian, at most 4 per list. If the product type is unclear, leave the arrays empty.
- Never say the manufacturer recommends something unless it is visible in the photo.
- Give no medical advice and no dosage. If the product looks like a medicine or medical device, put one point in "general.tips" telling the person to read the leaflet and ask a pharmacist.
- Ukrainian only.`;

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}
const str = (v, n) => String(v || '').slice(0, n);
const list = (a, max = 6, len = 240) =>
  Array.isArray(a) ? a.filter(x => typeof x === 'string' && x.trim()).slice(0, max).map(x => x.slice(0, len)) : [];

async function callClaude(env, content, maxTokens) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, messages: [{ role: 'user', content }] }),
  });
  if (!r.ok) throw new Error('upstream ' + r.status);
  const data = await r.json();
  const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

export default {
  async fetch(request, env) {
    const allowed = env.ALLOWED_ORIGIN || '';
    const origin = request.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': allowed,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Vary': 'Origin',
    };

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'POST') return json({ error: 'method' }, 405, cors);
    if (!allowed || origin !== allowed) return json({ error: 'forbidden' }, 403, cors);
    if (!env.ANTHROPIC_API_KEY) return json({ error: 'no key' }, 500, cors);

    let body;
    try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400, cors); }

    const image = body.image;
    const mediaType = body.media_type || 'image/jpeg';
    const hasImage = typeof image === 'string' && image.length > 0;
    if (hasImage && (image.length < 100 || image.length > 5500000)) return json({ error: 'bad image' }, 400, cors);
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(mediaType)) return json({ error: 'bad type' }, 400, cors);
    const imgBlock = hasImage ? [{ type: 'image', source: { type: 'base64', media_type: mediaType, data: image } }] : [];

    try {
      if (body.mode === 'guide') {
        const name = str(body.name, 200);
        if (!name) return json({ error: 'no name' }, 400, cors);
        const info = 'Product: ' + name + '\nBrand: ' + str(body.brand, 100) + '\nType: ' + str(body.type, 100) +
          '\nPhoto attached: ' + (hasImage ? 'yes' : 'no');
        const p = await callClaude(env, [...imgBlock, { type: 'text', text: GUIDE_PROMPT + '\n\n' + info }], 1200);
        const L = (p && p.label) || {}, G = (p && p.general) || {};
        return json({
          label: {
            readable: L.readable === true,
            how_to_use: list(L.how_to_use), when_to_use: list(L.when_to_use),
            when_not_to_use: list(L.when_not_to_use), warnings: list(L.warnings),
            after_opening: str(L.after_opening, 120),
          },
          general: { when_to_use: list(G.when_to_use, 4), when_not_to_use: list(G.when_not_to_use, 4), tips: list(G.tips, 4) },
        }, 200, cors);
      }

      // Режим за замовчуванням: розпізнавання продукту за фото
      if (!hasImage) return json({ error: 'bad image' }, 400, cors);
      const p = await callClaude(env, [...imgBlock, { type: 'text', text: ID_PROMPT }], 400);
      if (!p) return json({ name: '', brand: '', type: '', volume: '', confidence: 'low' }, 200, cors);
      return json({
        name: str(p.name, 200), brand: str(p.brand, 100), type: str(p.type, 100), volume: str(p.volume, 50),
        confidence: ['high', 'medium', 'low'].includes(p.confidence) ? p.confidence : 'low',
      }, 200, cors);
    } catch {
      return json({ error: 'upstream' }, 502, cors);
    }
  },
};
