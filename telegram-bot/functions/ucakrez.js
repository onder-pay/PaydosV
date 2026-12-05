// ===== ✈️ Uçuş rezervasyonu (gruba atılan PDF: CheckMyTrip / Amadeus, havayolu e-bileti) =====
// Yolcu(lar) açık vize başvurusuyla ad soyadla eşleşir → Vize Evrak "Uçak rezervasyon çıktısı" satırı.
// Gidiş-dönüş tarihleri seyahat dosyasına yazılır, otel ve sigortayla karşılaştırılır (seyahatdosya.js).
const { normTr, titleCaseTr, dmy } = require('./tr');
const { veIdOf, veYukle } = require('./fuarkart');

const esc = (s) => String(s == null ? '' : s).replace(/[_*`[]/g, '\\$&');
const closed = (v) => /onay|red|iptal/.test(normTr(v.status));
const ymdOk = (x) => /^\d{4}-\d{2}-\d{2}$/.test(String(x || ''));
const words = (s) => normTr(s).split(/[^a-z0-9]+/).filter(Boolean);

// Uçuş rezervasyonu mu (fuar / sigorta / VFS değilse çağrılır)
const isUcak = (text) => {
  const t = normTr(text);
  const n = [/booking ref|pnr|rezervasyon kodu|reservation code/, /departure|kalkis|gidis/, /arrival|varis|donus/, /airlines|havayollari|hava yollari|flight|ucus|\b(tk|pc|xq|vf|aj|lh) ?\d{2,4}\b/].filter(re => re.test(t)).length;
  return n >= 3;
};

const PROMPT = `Bu bir ucus rezervasyonu / e-bilet. SADECE gecerli JSON:
{"type":"ucak","pnr":"","yolcular":[""],"gidis":"YYYY-MM-DD","donus":"YYYY-MM-DD","rota":"","varisSehri":"","ulke":""}
- yolcular: AD SOYAD (Mr/Mrs/Bay/Bayan unvanini atla). gidis: ilk ucusun tarihi; donus: son (donus) ucusun tarihi, tek yon ise bos
- rota: kisa ("İstanbul SAW → Dortmund → İstanbul SAW"). varisSehri: yurt disindaki varis sehri. ulke Turkce
- Ucus rezervasyonu DEGILSE {"type":"none"}. Tahmin etme.`;

const readFromText = async (ai, key, text) => {
  const t = await ai(key, [{ role: 'user', content: `BELGE METNI:\n${String(text).slice(0, 10000)}\n\n${PROMPT}` }], 500);
  const m = String(t || '').replace(/```json|```/g, '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { const j = JSON.parse(m[0]); return j && j.type === 'ucak' ? j : null; } catch { return null; }
};

const handleUcak = async ({ db, vdb, veUpload, json, file }) => {
  const tarih = ymdOk(json.gidis) ? `${dmy(json.gidis)}${ymdOk(json.donus) ? ` – ${dmy(json.donus)}` : ' (tek yön)'}` : '';
  const head = `✈️ *Uçuş rezervasyonu*${json.pnr ? ` — PNR ${esc(json.pnr)}` : ''}${tarih ? `\n🗓 ${tarih}` : ''}${json.rota ? `\n🛫 ${esc(json.rota)}` : ''}`;
  const yolcu = (Array.isArray(json.yolcular) ? json.yolcular : []).map(x => String(x || '').replace(/^\S+\s+/, (w) => /^(mrs|mr|ms|miss|bay|bayan)\.?\s$/.test(normTr(w)) ? '' : w).replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 9);
  if (!(yolcu).length) return ''; // kişi yok (ör. otel fiyat listesi) — gruba boş mesaj atılmaz
  const visas = (await db.collection('visa_applications').get()).docs.map(d => ({ ...d.data(), _ref: d.ref }));
  const { matchVisas } = require('./gelenmail');
  const key = (s) => words(s).sort().join(' ');
  const lines = [];
  for (const ad of yolcu) {
    const okunan = new Set(words(ad));
    let cand = visas.filter(v => !closed(v) && key(v.customerName) === key(ad));
    if (!cand.length) cand = matchVisas({ name: ad, pnr: '', purpose: json.ulke || '' }, visas).filter(v => okunan.has(words(v.customerName).pop()));
    if (cand.length > 1 && json.ulke) { const u = cand.filter(v => normTr(v.country) === normTr(json.ulke)); if (u.length) cand = u; }
    const nmAd = esc(titleCaseTr(ad));
    if (cand.length !== 1) { lines.push(`⚠️ ${nmAd} — ${cand.length ? `${cand.length} açık başvuru, hangisi belli değil` : 'açık vize başvurusu bulunamadı'}`); continue; }
    const v = cand[0];
    const nm = `${esc(titleCaseTr(v.customerName || ad))} · ${esc(v.visaDuration || v.country || 'vize')}`;
    const dosya = await require('./seyahatdosya').isleVeKontrol({ v, ref: v._ref, tur: 'ucak', r: { bas: json.gidis, bit: json.donus, yer: json.varisSehri } });
    const kapsam = dosya.length ? `\n   ${dosya.join('\n   ')}` : '';
    const veId = veIdOf(v.evrakLink);
    if (!veId) { lines.push(`⚠️ ${nm} — Vize Evrak linki yok, yüklenmedi${kapsam}`); continue; }
    if (!vdb) { lines.push(`⚠️ ${nm} — Vize Evrak bağlantısı yok`); continue; }
    try {
      const r = await veYukle({ vdb, veUpload, veId, buf: file.buf, mime: file.mime, slots: ['ucak_rezervasyon'], yeniAd: 'Uçak rezervasyonu (Telegram)', not: `Telegram botu — ${json.pnr ? `PNR ${json.pnr} ` : ''}${tarih}`, dosyaAd: 'ucak_rezervasyon', kaynak: 'paydos_tur', degistir: 'hep' });
      lines.push(r.ok ? `✅ ${nm} — Vize Evrak'a yüklendi${kapsam}` : `⚠️ ${nm} — ${r.text.replace(/^⚠️\s*/, '')}`);
    } catch (e) { console.error('[ucak] Vize Evrak:', e); lines.push(`⚠️ ${nm} — yüklenemedi: ${esc(String(e.message || e).slice(0, 80))}`); }
  }
  return `${head}\n\n${lines.join('\n')}`;
};

module.exports = { isUcak, readFromText, handleUcak };
