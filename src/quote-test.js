// Staging-only trial: reads one quote photo with a chosen Workers AI model and returns the values and the time taken.
// It exists to compare speed and mistakes before building a real feature. The photo is not stored and nothing is saved.
export const MODELS = { clairic: '@cf/cloudflare/clairic', flash: '@cf/cloudflare/clairic-flash', gemma: '@cf/google/gemma-4-26b-a4b-it' };
const won = (instructions) => ({ type: 'number', decimals: 0, unit: 'KRW', instructions: instructions + ' Korean won. Null if it is not in the photo.' });
const num = (instructions) => ({ type: 'number', decimals: 0, instructions: instructions + ' Null if it is not in the photo.' });
export const FIELDS = {
  meal_price: won('Buffet or meal price for one adult (식대, 대인).'),
  child_meal_price: won('Meal price for one child (소인).'),
  min_guests: num('Minimum guaranteed number of guests (보증인원).'),
  max_guests: num('Maximum number of guests the venue holds (최대 인원).'),
  hall_fee: won('Hall or venue rental fee (대관료, House Rent), as the total amount and not the hourly rate.'),
  hall_hours: num('Hours of hall rental that the fee covers.'),
  flowers: won('Main flower decoration price (플라워, 꽃장식), not the bridal room flowers.'),
  bridal_flowers: won('Bridal room flower price (신부대기실).'),
  sound: won('Sound or AV equipment price (음향).'),
  mc: won('Professional MC price (사회자).'),
  photo: won('Ceremony photography price (본식 스냅).'),
  video: won('Ceremony video price (본식 영상).'),
  after_party: won('After-party price (애프터파티).'),
  shuttle: won('Shuttle bus price for one bus (셔틀버스).'),
  led: won('LED screen price.'),
  tent: won('Tent price (텐트).'),
  deposit: won('Deposit (계약금).'),
  discount_percent: num('Discount rate in percent (할인율).'),
  total_payment: won('Final total to pay (총 결제금액, 합계), only if a total is printed or written.')
};
const MAX_B64 = 4 * 1024 * 1024; // the models take images up to 4 MiB
const TIMEOUT = 90_000;

const dataUrl = (i) => `data:${i.mime};base64,${i.data}`;
export function requestFor(model, image) {
  if (model !== 'gemma') return { model, images: [dataUrl(image)], fields: FIELDS };
  const list = Object.entries(FIELDS).map(([k, f]) => `- ${k}: ${f.instructions}`).join('\n');
  return {
    messages: [
      { role: 'system', content: 'You read Korean wedding venue quotes. Copy numbers exactly as printed. Never guess. Reply with one JSON object only: every key listed, each a plain number or null.' },
      { role: 'user', content: [{ type: 'image_url', image_url: { url: dataUrl(image) } }, { type: 'text', text: 'Read this quote. Keys:\n' + list }] }
    ],
    max_tokens: 1500, temperature: 0, chat_template_kwargs: { enable_thinking: false }
  };
}
const asNum = (v) => { if (v == null || v === '') return null; const n = Number(String(v).replace(/[^\d.-]/g, '')); return Number.isFinite(n) ? n : null; };
// Both model families → { field: { value, confidence } }
export function valuesFrom(model, res) {
  if (model !== 'gemma') {
    const a = (res && (res.answers || (res.result && res.result.answers))) || null; if (!a) return null;
    return Object.fromEntries(Object.keys(FIELDS).map((k) => [k, { value: a[k] ? asNum(a[k].value) : null, confidence: a[k] && typeof a[k].confidence === 'number' ? a[k].confidence : null }]));
  }
  const m = res && res.choices && res.choices[0] && res.choices[0].message; let t = (m && m.content) || (res && res.response) || '';
  if (typeof t === 'string') { const a = t.indexOf('{'), b = t.lastIndexOf('}'); try { t = JSON.parse(t.slice(a, b + 1)); } catch { return null; } }
  return t && typeof t === 'object' ? Object.fromEntries(Object.keys(FIELDS).map((k) => [k, { value: asNum(t[k]), confidence: null }])) : null;
}

export async function quoteTest(env, b) {
  const model = b && b.model, image = b && b.image;
  if (!Object.hasOwn(MODELS, String(model))) return { status: 400, body: { error: 'bad_model' } };
  if (!image || !['image/jpeg', 'image/png', 'image/webp'].includes(image.mime) || typeof image.data !== 'string' || !/^[A-Za-z0-9+/]+=*$/.test(image.data)) return { status: 400, body: { error: 'bad_image' } };
  if (image.data.length * 0.75 > MAX_B64) return { status: 413, body: { error: 'too_large' } };
  if (!env.AI || typeof env.AI.run !== 'function') return { status: 503, body: { error: 'ai_not_configured' } };
  const t0 = Date.now(); let timer;
  try {
    const res = await Promise.race([env.AI.run(MODELS[model], requestFor(model, image)), new Promise((_, no) => { timer = setTimeout(() => no(new Error('No answer after 90 seconds')), TIMEOUT); })]);
    const values = valuesFrom(model, res);
    return { status: 200, body: { model, ms: Date.now() - t0, values, usage: (res && res.usage) || null, error: values ? null : 'The model answered, but not in a readable form' } };
  } catch (e) {
    // This page is a test tool for the site's admin, so the model's own message is shown: it is what we need to learn.
    return { status: 200, body: { model, ms: Date.now() - t0, values: null, usage: null, error: String((e && e.message) || e).slice(0, 300) } };
  } finally { clearTimeout(timer); }
}
