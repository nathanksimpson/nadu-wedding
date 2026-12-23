// Staging-only page: sends one photo to three models and shows the answers side by side.
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const MODELS = [['clairic', 'Clairic'], ['flash', 'Clairic Flash'], ['gemma', 'Gemma 4 (last time’s model)']];
  const LABELS = { meal_price: 'Meal, adult', child_meal_price: 'Meal, child', min_guests: 'Minimum guests', max_guests: 'Maximum guests', hall_fee: 'Hall rental', hall_hours: 'Hall hours', flowers: 'Flowers', bridal_flowers: 'Bridal room flowers', sound: 'Sound', mc: 'MC', photo: 'Photos', video: 'Video', after_party: 'After-party', shuttle: 'Shuttle bus', led: 'LED screen', tent: 'Tent', deposit: 'Deposit', discount_percent: 'Discount %', total_payment: 'Total to pay' };
  let image = null, results = {};
  const cell = (tag, text, cls) => { const e = document.createElement(tag); e.textContent = text; if (cls) e.className = cls; return e; };
  const show = (v) => (v == null ? '–' : v.toLocaleString('en-US'));

  // Phone photos are large: shrink to 2,200 px on the long side, which keeps small print readable.
  async function shrink(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image(); img.src = url; await img.decode();
      const k = Math.min(1, 2200 / Math.max(img.naturalWidth, img.naturalHeight)), c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k); c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      return c.toDataURL('image/jpeg', 0.88);
    } finally { URL.revokeObjectURL(url); }
  }
  function draw() {
    const head = document.createElement('tr'); head.append(cell('th', 'Item'));
    MODELS.forEach(([k, name]) => { const th = cell('th', name), r = results[k]; th.append(document.createElement('br'), cell('small', !r ? 'reading…' : (r.ms / 1000).toFixed(1) + ' s')); head.append(th); });
    $('head').replaceChildren(head);
    const rows = Object.keys(LABELS).map((f) => {
      const tr = document.createElement('tr'); tr.append(cell('td', LABELS[f]));
      const seen = new Set();
      MODELS.forEach(([k]) => { const v = results[k] && results[k].values && results[k].values[f], td = cell('td', v ? show(v.value) : ''); if (v) { seen.add(v.value); if (v.confidence != null && v.value != null) td.append(cell('small', Math.round(v.confidence * 100) + '%')); } tr.append(td); });
      if (seen.size > 1) tr.className = 'differ'; return tr;
    });
    const errs = MODELS.filter(([k]) => results[k] && results[k].error).map(([k, name]) => { const tr = document.createElement('tr'), td = cell('td', `${name}: ${results[k].error}`, 'err'); td.colSpan = 4; tr.append(td); return tr; });
    $('body').replaceChildren(...errs, ...rows); $('out').hidden = false; $('legend').hidden = false;
  }
  async function read(model) {
    const t0 = Date.now();
    try {
      const r = await fetch('/api/quote-test', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, image }) });
      const d = await r.json().catch(() => ({}));
      results[model] = r.ok ? d : { ms: Date.now() - t0, values: null, error: r.status === 401 || r.status === 404 ? 'Sign in on staging with your admin account first' : d.error === 'daily_limit' ? 'Today’s limit of 60 readings is used up' : 'Error: ' + (d.error || r.status) };
    } catch (e) { results[model] = { ms: Date.now() - t0, values: null, error: 'Could not reach the server' }; }
    draw();
  }
  $('file').addEventListener('change', async (e) => {
    const f = e.target.files[0]; if (!f) return; $('status').textContent = '';
    try { const u = await shrink(f); $('photo').src = u; $('photo').hidden = false; image = { mime: 'image/jpeg', data: u.split(',')[1] }; $('go').disabled = false; }
    catch (err) { image = null; $('go').disabled = true; $('photo').hidden = true; $('status').textContent = 'This photo could not be opened. Try a JPEG or a screenshot of it.'; }
    e.target.value = '';
  });
  $('go').addEventListener('click', async () => {
    if (!image) return; results = {}; $('go').disabled = true; $('copy').hidden = true; $('status').textContent = 'Reading…'; draw();
    await Promise.all(MODELS.map(([k]) => read(k)));
    $('go').disabled = false; $('copy').hidden = false; $('status').textContent = 'Done';
  });
  $('copy').addEventListener('click', () => {
    const t = [['Item', ...MODELS.map((m) => m[1])], ['Seconds', ...MODELS.map(([k]) => (results[k].ms / 1000).toFixed(1))], ...Object.keys(LABELS).map((f) => [LABELS[f], ...MODELS.map(([k]) => { const v = results[k].values && results[k].values[f]; return v ? show(v.value) + (v.confidence != null && v.value != null ? ` (${Math.round(v.confidence * 100)}%)` : '') : ''; })]), ['Error', ...MODELS.map(([k]) => results[k].error || '')]].map((r) => r.join('\t')).join('\n');
    navigator.clipboard.writeText(t).then(() => { $('status').textContent = 'Copied'; }, () => { $('status').textContent = 'Copying was blocked. Take a screenshot instead.'; });
  });
  window.NaduDrop($('file'), { text: 'Choose or drop a photo of a quote', hint: 'JPEG, PNG or an iPhone photo', icon: '⇪' });
  fetch('/api/me', { credentials: 'same-origin' }).then((r) => { $('gate').hidden = r.ok; }).catch(() => {});
}());
