// ===== 🏨 Otel rezervasyonu (gruba atılan PDF: Hotels.com, Booking.com, otel teyidi) =====
// Misafir(ler) açık vize başvurusuyla ad soyadla eşleşir (sırasız; soyad şartı) → Vize Evrak "Otel rezervasyon çıktısı" satırı.
// Mesajda ücretsiz iptal son günü gösterilir (vize için alınıp sonra iptal edilen rezervasyonda kaçmasın);
// başvuruda seyahat tarihi boşsa otel giriş-çıkış tarihleri yazılır, varsa kapsıyor mu bakılır.
const { normTr, titleCaseTr, dmy } = require('./tr');
const { veIdOf, veYukle } = require('./fuarkart');

const esc = (s) => String(s == null ? '' : s).replace(/[_*`[]/g, '\\$&');
const closed = (v) => /onay|red|iptal/.test(normTr(v.status));
const ymdOk = (x) => /^\d{4}-\d{2}-\d{2}$/.test(String(x || ''));
const words = (s) => normTr(s).split(/[^a-z0-9]+/).filter(Boolean);

// Otel rezervasyonu mu (fuar / sigorta / VFS değilse çağrılır). Bazı PDF'lerde fonttan 'i' harfleri düşüyor ("G r ş") — ASCII ibarelere bakılır
const isOtel = (text) => {
  const t = normTr(text);
  return /hotels\.com|booking\.com|expedia|agoda|trivago|\bhotel\b|\botel\b|konaklama/.test(t) && /rezervasyon|reservation|booking|check|cikis|giris|nights?|gece/.test(t);
};

const PROMPT = `Bu bir otel rezervasyon belgesi (metinde bazi harfler dusmus olabilir: "G r ş" = Giriş). SADECE gecerli JSON:
{"type":"otel","otel":"","sehir":"","ulke":"","giris":"YYYY-MM-DD","cikis":"YYYY-MM-DD","misafirler":[""],"cocukSayisi":0,"rezNo":"","iptalSon":"YYYY-MM-DD","toplam":"","paraBirimi":""}
- misafirler: rezervasyon sahibi ve belgede adi gecen diger misafirler (AD SOYAD, Turkce harfler aynen). Tire ile birlesik adlari AYIR: "RAŞİT-AYNUR ŞAMA" → "RAŞİT ŞAMA", "AYNUR ŞAMA"
- cocukSayisi: "2 çocuk" / "2 children" gibi adi yazilmayan cocuk sayisi (yoksa 0)
- iptalSon: ucretsiz iptal icin son gun (yoksa bos). ulke Turkce. Otel rezervasyonu DEGILSE {"type":"none"}. Tahmin etme.`;

const readFromText = async (ai, key, text) => {
  const t = await ai(key, [{ role: 'user', content: `BELGE METNI:\n${String(text).slice(0, 10000)}\n\n${PROMPT}` }], 600);
  const m = String(t || '').replace(/```json|```/g, '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { const j = JSON.parse(m[0]); return j && j.type === 'otel' ? j : null; } catch { return null; }
};

const handleOtel = async ({ db, vdb, veUpload, json, file }) => {
  const tarih = ymdOk(json.giris) ? `${dmy(json.giris)}${ymdOk(json.cikis) ? ` – ${dmy(json.cikis)}` : ''}` : '';
  const iptal = ymdOk(json.iptalSon) ? `\n🔔 Ücretsiz iptal son gün: *${dmy(json.iptalSon)}*` : '';
  const head = `🏨 *Otel rezervasyonu*${json.otel ? ` — ${esc(json.otel)}` : ''}${tarih ? `\n🗓 ${tarih}${json.sehir ? ` · ${esc(json.sehir)}` : ''}` : ''}${json.rezNo ? `\n🔢 ${esc(json.rezNo)}` : ''}${iptal}`;
  // "RAŞİT-AYNUR ŞAMA" → "RAŞİT ŞAMA", "AYNUR ŞAMA" (yapay zekâ ayırmadıysa)
  const ayir = (x) => { const w = String(x || '').replace(/\s+/g, ' ').trim().split(' '); if (w.length < 2 || !/-/.test(w[0])) return [w.join(' ')]; const soy = w.slice(1).join(' '); return w[0].split('-').filter(Boolean).map(a => `${a} ${soy}`); };
  const misafir = [...new Set((Array.isArray(json.misafirler) ? json.misafirler : []).flatMap(ayir).filter(Boolean))].slice(0, 8);
  if (!(misafir).length) return ''; // kişi yok (ör. otel fiyat listesi) — gruba boş mesaj atılmaz
  const visas = (await db.collection('visa_applications').get()).docs.map(d => ({ ...d.data(), _ref: d.ref }));
  const { matchVisas } = require('./gelenmail');
  const key = (s) => words(s).sort().join(' ');
  const lines = [];
  const islenen = new Set(); // başvuru → bir kez
  // Bir başvuruya yükle + tarih kontrolü (misafir ya da adı yazılmayan çocuk için ortak)
  const yukle = async (v, ad, etiket = '') => {
    islenen.add(v._ref.path || v.id);
    const nm = `${esc(titleCaseTr(v.customerName || ad))}${etiket} · ${esc(v.visaDuration || v.country || 'vize')}`;
    const dosya = await require('./seyahatdosya').isleVeKontrol({ v, ref: v._ref, tur: 'otel', r: { bas: json.giris, bit: json.cikis, yer: json.sehir } });
    const kapsam = dosya.length ? `\n   ${dosya.join('\n   ')}` : '';
    const veId = veIdOf(v.evrakLink);
    if (!veId) { lines.push(`⚠️ ${nm} — Vize Evrak linki yok, yüklenmedi${kapsam}`); return; }
    if (!vdb) { lines.push(`⚠️ ${nm} — Vize Evrak bağlantısı yok`); return; }
    try {
      const r = await veYukle({ vdb, veUpload, veId, buf: file.buf, mime: file.mime, slots: ['otel_rezervasyon'], yeniAd: 'Otel rezervasyonu (Telegram)', not: `Telegram botu — ${json.otel || 'otel'}${tarih ? ` ${tarih}` : ''}${ymdOk(json.iptalSon) ? ` · iptal son ${dmy(json.iptalSon)}` : ''}`, dosyaAd: 'otel_rezervasyon', kaynak: 'paydos_tur', degistir: 'hep' });
      lines.push(r.ok ? `✅ ${nm} — Vize Evrak'a yüklendi${kapsam}` : `⚠️ ${nm} — ${r.text.replace(/^⚠️\s*/, '')}`);
    } catch (e) { console.error('[otel] Vize Evrak:', e); lines.push(`⚠️ ${nm} — yüklenemedi: ${esc(String(e.message || e).slice(0, 80))}`); }
  };
  const bulunan = [];
  for (const ad of misafir) {
    const okunan = new Set(words(ad));
    let cand = visas.filter(v => !closed(v) && key(v.customerName) === key(ad));
    if (!cand.length) cand = matchVisas({ name: ad, pnr: '', purpose: json.ulke || '' }, visas).filter(v => okunan.has(words(v.customerName).pop()));
    if (cand.length > 1 && json.ulke) { const u = cand.filter(v => normTr(v.country) === normTr(json.ulke)); if (u.length) cand = u; }
    const nmAd = esc(titleCaseTr(ad));
    if (cand.length !== 1) { lines.push(`⚠️ ${nmAd} — ${cand.length ? `${cand.length} açık başvuru, hangisi belli değil` : 'açık vize başvurusu bulunamadı'}`); continue; }
    if (islenen.has(cand[0]._ref.path || cand[0].id)) continue;
    bulunan.push(cand[0]);
    await yukle(cand[0], ad);
  }
  // Adı yazılmayan çocuklar ("2 çocuk"): rezervasyon sahibinin müşteri kartındaki aile bağlantısından (nüfus kaydı / Aile kutusu)
  const cocukSay = parseInt(json.cocukSayisi, 10) || 0;
  if (cocukSay > 0 && bulunan.length) {
    const custs = new Map((await db.collection('customers').get()).docs.map(d => [d.id, { ...d.data(), _docId: d.id }]));
    const custOf = (id) => custs.get(String(id)) || [...custs.values()].find(c => String(c.id) === String(id));
    const cocukIds = new Set();
    bulunan.forEach(v => { const c = custOf(v.customerId); (Array.isArray(c?.family) ? c.family : []).filter(f => f.rel === 'Çocuk').forEach(f => cocukIds.add(String(f.id))); });
    const cocukVisas = visas.filter(v => !closed(v) && cocukIds.has(String(v.customerId)) && !islenen.has(v._ref.path || v.id) && (!json.ulke || !v.country || normTr(v.country) === normTr(json.ulke))).slice(0, cocukSay);
    for (const v of cocukVisas) await yukle(v, '', ' (çocuk)');
    if (cocukVisas.length < cocukSay) lines.push(`ℹ️ Rezervasyonda ${cocukSay} çocuk var — ${cocukVisas.length ? `${cocukVisas.length} tanesi aile bağlantısından bulundu` : 'aile bağlantısından açık başvurusu bulunamadı'}; kalanlara elle yükleyin (müşteri kartında Aile bölümü dolu olmalı)`);
  }
  return `${head}\n\n${lines.join('\n')}`;
};

module.exports = { isOtel, readFromText, handleOtel };
