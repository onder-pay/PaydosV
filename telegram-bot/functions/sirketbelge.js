// ===== 🏢 Şirket belgesi (oda faaliyet belgesi, vergi levhası, imza sirküleri, ticaret sicil gazetesi) =====
// Belgede KİŞİ yok, FİRMA var → eşleştirme firmaya göre: CRM'de firması bu unvana uyan müşterilerin AÇIK vize başvuruları.
// Her birinin Vize Evrak kaydında ilgili satıra (oda_kaydi / vergi_levhasi / imza_sirkuleri / ticaret_sicil) yüklenir,
// durum "kontrol bekliyor". Dolu / onaylı satırın üzerine yazılmaz (yeni satır açılır).
// Firma eşleşmesi sıkı: unvanın ayırt edici ilk iki kelimesi aynı olmalı ("TURKEY QTS …" ↔ "Turkey QTS Sertifikasyon");
// yalnız "Turkey" gibi tek kelime yetmez. Oda belgesi 3 aydan eskiyse uyarılır.
const { normTr, titleCaseTr, dmy } = require('./tr');
const { veIdOf, veYukle } = require('./fuarkart');

const esc = (s) => String(s == null ? '' : s).replace(/[_*`[]/g, '\\$&');
const ymdOk = (x) => /^\d{4}-\d{2}-\d{2}$/.test(String(x || ''));
const closed = (v) => /onay|red|iptal/.test(normTr(v.status));

const TURLER = {
  // ay: geçerlilik (konsolosluk kuralı) — eskiyse uyarılır ve sonradan açılan başvurulara eklenmez
  oda: { ad: 'Oda faaliyet belgesi', slots: ['oda_kaydi'], dosya: 'oda_faaliyet', ay: 3 },
  sicilsuret: { ad: 'Oda sicil kayıt sureti', slots: ['sicil_kayit_sureti'], dosya: 'sicil_kayit_sureti', ay: 6 },
  vergi: { ad: 'Vergi levhası', slots: ['vergi_levhasi'], dosya: 'vergi_levhasi' },
  imza: { ad: 'İmza sirküleri', slots: ['imza_sirkuleri'], dosya: 'imza_sirkuleri' },
  sicil: { ad: 'Ticaret sicil gazetesi', slots: ['ticaret_sicil'], dosya: 'ticaret_sicil' },
};

// PDF metninden tür (yoksa null)
const turOfText = (text) => {
  const t = normTr(text);
  if (/sicil kayit sureti|kayit sureti/.test(t)) return 'sicilsuret';
  if (/oda faaliyet belgesi|faaliyet belgesi|oda kayit belgesi/.test(t)) return 'oda';
  if (/vergi levhasi/.test(t)) return 'vergi';
  if (/imza sirkuleri/.test(t)) return 'imza';
  if (/ticaret sicil(i)? gazetesi/.test(t)) return 'sicil';
  return null;
};

const PROMPT = `Bu bir Turk sirket belgesi. SADECE gecerli JSON dondur:
{"type":"sirket","belge":"oda|sicilsuret|vergi|imza|sicil","unvan":"","tarih":"YYYY-MM-DD","vkn":"","odaSicilNo":"","sonYil":0}
- belge: oda (Oda faaliyet belgesi), sicilsuret (Ticaret/Sanayi Odasi SICIL KAYIT SURETI), vergi (vergi levhasi), imza (imza sirkuleri), sicil (ticaret sicil gazetesi)
- unvan: firmanin TAM ticaret unvani, Turkce harflerle aynen ("TURKEY QTS ULUSLARARASI ... LİMİTED ŞİRKETİ")
- odaSicilNo: "Oda Sicil No" (orn 34997) — Ticaret Sicil No DEGIL. tarih: belgenin duzenlenme tarihi (belgedeki "Tarih:" alani; GG.AA.YYYY → YYYY-MM-DD). vkn: vergi kimlik no varsa.
- sonYil: YALNIZ vergi levhasinda — "YIL / BEYAN OLUNAN MATRAH" tablosundaki EN BUYUK yil (orn 2025). Bulamadigin alani bos birak, tahmin etme.`;

const readFromText = async (ai, key, text) => {
  const t = await ai(key, [{ role: 'user', content: `BELGE METNI:\n${String(text).slice(0, 8000)}\n\n${PROMPT}` }], 400);
  const m = String(t || '').replace(/```json|```/g, '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { const j = JSON.parse(m[0]); return j && j.type === 'sirket' && j.unvan ? j : null; } catch { return null; }
};

// Unvanın ayırt edici kelimeleri (hukuki ek ve genel kelimeler atılır)
const GENEL = new Set(['ltd', 'limited', 'sti', 'sirketi', 'sirket', 'as', 'a', 's', 'anonim', 'san', 'sanayi', 'tic', 'ticaret', 've', 'ith', 'ithalat', 'ihr', 'ihracat', 'paz', 'pazarlama', 'ic', 'dis', 'ltdsti', 'koll', 'kollektif', 'sirk']);
const sigWords = (s) => normTr(s).replace(/[.,&()/'"-]+/g, ' ').split(/\s+/).filter(w => w && !GENEL.has(w));
const firmaUyar = (unvan, firma) => {
  const A = sigWords(unvan), B = sigWords(firma);
  if (!A.length || !B.length) return false;
  if (A.length >= 2 && B.length >= 2) return A[0] === B[0] && A[1] === B[1];
  // tek ayırt edici kelimeli firma ("Myhome Tekstil Ltd" → myhome, tekstil = 2; "Ekizoğlu Ltd" → 1): kelime uzun ve aynı olmalı
  const k = (A.length === 1 ? A : B)[0];
  return k.length >= 5 && A[0] === B[0];
};

// 🗄 Firma belgeleri deposu: CRM Firestore company_docs/<anahtar> — belge bir kez firmaya kaydedilir;
// o firmadan sonradan açılan Vize Evrak başvurularına oradan otomatik eklenir (firmaBelgeleriniEkle).
// Firma kimliği = DTO ODA SİCİL NO (anahtar "s34997"): oda faaliyet belgesinde yazar; yoksa unvan DTO üye listesinde
// (CRM public/companies.json — müşteri formundaki firma seçicinin listesi) aranır. Listede de yoksa unvanın ayırt edici
// ilk iki kelimesi ("n_turkey_qts"). Listede olmayan firma belgeyle "yeni firma" olarak eklenir (CRM firma seçicide çıkar).
const unvanNorm = (s) => normTr(s).replace(/[^a-z0-9]+/g, ' ').trim();
const firmaKey = (unvan) => sigWords(unvan).slice(0, 2).join('_').replace(/[^a-z0-9_]/g, '').slice(0, 80);
let _dto = null; // Map(unvanNorm → sicil)
let dtoLoader = async () => {
  const r = await fetch('https://crm.paydostur.com/companies.json');
  if (!r.ok) throw new Error('DTO listesi ' + r.status);
  return await r.json();
};
const setDtoLoader = (fn) => { dtoLoader = fn; _dto = null; };
const dtoMap = async () => {
  if (_dto) return _dto;
  try { _dto = new Map((await dtoLoader()).map(([u, n]) => [unvanNorm(u), String(n || '')])); }
  catch (e) { console.warn('[firma] DTO listesi:', e.message); _dto = new Map(); }
  return _dto;
};
const sicilOf = (x) => String(x || '').replace(/\D/g, '');
// (unvan, okunan sicil) → { key, sicil, dto }
const kimlikSync = (unvan, sicil, map) => {
  const s = sicilOf(sicil) || map.get(unvanNorm(unvan)) || '';
  return { key: s ? `s${s}` : (firmaKey(unvan) ? `n_${firmaKey(unvan)}` : ''), sicil: s, dto: map.has(unvanNorm(unvan)) };
};
const sonGun = (tarih, ay) => { const x = new Date(tarih + 'T12:00:00Z'); x.setUTCMonth(x.getUTCMonth() + ay); return x.toISOString().slice(0, 10); };
// Belge geçerlilik süresini aşmış mı (tarih yoksa bilinmez → eski sayılmaz)
// Vergi levhası güncel mi (levhadaki "YIL" tablosunun en büyük yılı = son beyan yılı):
//  Y yılında, Y-1 kazancının levhası: gelir vergisi (şahıs) 1 Nisan, kurumlar vergisi (Ltd/AŞ) 1 Mayıs'ta oluşur;
//  en geç 31 Mayıs'a kadar alınmalı. → 1 Haziran'dan itibaren Y-1 şart; ocak–mayıs Y-2 de geçerli
//  (nisan–mayıs "geçiş": yenisi çıktı, 31 Mayıs'a kadar alınmalı).
const vergiBeklenenYil = (now = new Date()) => now.getMonth() >= 5 ? now.getFullYear() - 1 : now.getFullYear() - 2;
const vergiGecis = (now = new Date()) => now.getMonth() === 3 || now.getMonth() === 4; // nisan, mayıs
const vergiGuncel = (yil) => { const y = parseInt(yil, 10); return y > 2000 ? y >= vergiBeklenenYil() : null; }; // null = bilinmiyor
const eskiBelge = (tur, tarih) => { const ay = TURLER[tur]?.ay; if (!ay || !ymdOk(tarih)) return false; const s = new Date(tarih + 'T12:00:00Z'); s.setUTCMonth(s.getUTCMonth() + ay); return Date.now() > s.getTime(); };

const firmaBelgesiKaydet = async ({ db, json, file, crmStore, kim }) => {
  if (!kim.key) return null;
  const { url, path } = await crmStore(file.buf, file.mime, `firma_${kim.key}_${json.belge}`);
  const unvan = String(json.unvan || '').replace(/\s+/g, ' ').trim();
  await db.collection('company_docs').doc(kim.key).set({
    key: kim.key, unvan, unvanNorm: unvanNorm(unvan), ...(kim.sicil ? { odaSicilNo: kim.sicil } : {}), dtoListede: kim.dto,
    ...(json.vkn ? { vkn: String(json.vkn) } : {}), updatedAt: new Date().toISOString(),
    docs: { [json.belge]: { url, path, mime: file.mime, tarih: ymdOk(json.tarih) ? json.tarih : '', ...(parseInt(json.sonYil, 10) > 2000 ? { yil: parseInt(json.sonYil, 10) } : {}), at: new Date().toISOString() } },
  }, { merge: true });
  return kim.key;
};

// Müşterinin firma adından company_docs kaydı (sicil anahtarı → isim anahtarı → aynı unvan)
const firmaKaydiBul = async (db, companyName) => {
  if (!String(companyName || '').trim()) return null;
  const kim = kimlikSync(companyName, '', await dtoMap());
  for (const k of [kim.key, `n_${firmaKey(companyName)}`].filter(Boolean)) {
    const snap = await db.collection('company_docs').doc(k).get();
    if (snap.exists && (k.startsWith('s') || firmaUyar(snap.data().unvan || '', companyName))) return snap.data();
  }
  // Listede olmayan (sicil anahtarlı) yeni firma: kayıtlar arasında unvanı uyanı (koleksiyon küçük — firma sayısı kadar)
  try { const all = (await db.collection('company_docs').get()).docs.map(d => d.data()); return all.find(d => unvanNorm(d.unvan) === unvanNorm(companyName)) || all.find(d => firmaUyar(d.unvan || '', companyName)) || null; } catch { return null; }
};

// Yeni açılan Vize Evrak başvurusuna müşterinin firmasının kayıtlı belgelerini ekle → mesaj satırları
// readFile(path) → Buffer (CRM deposundan)
const firmaBelgeleriniEkle = async ({ db, vdb, veUpload, readFile, veId, companyName }) => {
  if (!vdb || !veId) return [];
  const d = await firmaKaydiBul(db, companyName);
  if (!d) return [];
  const out = [];
  for (const [tur, b] of Object.entries(d.docs || {})) {
    const T = TURLER[tur];
    if (!T || !b || !b.path) continue;
    if (eskiBelge(tur, b.tarih)) { out.push(`⚠️ ${T.ad} ${T.ay} aydan eski (${dmy(b.tarih)}) — eklenmedi, güncelini atın`); continue; }
    if (tur === 'vergi' && vergiGuncel(b.yil) === false) { out.push(`⚠️ Vergi levhası güncel değil (son beyan ${b.yil}, ${vergiBeklenenYil()} gerekli) — eklenmedi, yenisini atın`); continue; }
    try {
      const buf = await readFile(b.path);
      await veYukle({ vdb, veUpload, veId, buf, mime: b.mime || 'application/pdf', slots: T.slots, yeniAd: `${T.ad} (firma)`, not: `Firma belgelerinden otomatik (${b.tarih ? dmy(b.tarih) : 'tarihsiz'})`, dosyaAd: T.dosya, degistir: 'hep' });
      out.push(`🗄 ${T.ad} firma belgelerinden eklendi`);
    } catch (e) { console.warn('[firma] ekleme:', tur, e.message); out.push(`⚠️ ${T.ad} eklenemedi: ${String(e.message || e).slice(0, 60)}`); }
  }
  return out;
};

const handleSirketBelge = async ({ db, vdb, json, file, veUpload, crmStore }) => {
  const tur = TURLER[json.belge] || TURLER.oda;
  const unvan = String(json.unvan || '').replace(/\s+/g, ' ').trim();
  const vg = json.belge === 'vergi' ? vergiGuncel(json.sonYil) : undefined;
  const eskiMi = json.belge === 'vergi' ? vg === false : eskiBelge(json.belge, json.tarih);
  const vergiSatir = json.belge !== 'vergi' ? '' : vg === null ? '\n⚠️ Levhadaki beyan yılı okunamadı — güncel mi elle kontrol edin' : vg ? `\n📅 Son beyan yılı: ${json.sonYil} ✅ güncel${vergiGecis() && parseInt(json.sonYil, 10) < new Date().getFullYear() - 1 ? ` — ama ${new Date().getFullYear() - 1} levhası çıktı/çıkıyor, 31 Mayıs'a kadar yenisini alın` : ''}` : `\n📅 Son beyan yılı: ${json.sonYil} ⚠️ güncel değil — ${vergiBeklenenYil()} yılı beyanını gösteren levha gerekli (dijital.gib.gov.tr)`;
  const head = `🏢 *${tur.ad}*\n${esc(titleCaseTr(unvan) || '—')}${ymdOk(json.tarih) ? `\n📅 Belge tarihi: ${dmy(json.tarih)}${eskiMi ? ` ⚠️ ${tur.ay} aydan eski — konsolosluk güncel belge ister` : tur.ay ? ` ✅ geçerli (${dmy(sonGun(json.tarih, tur.ay))} tarihine kadar)` : ''}` : tur.ay ? `\n⚠️ Belgenin tarihi okunamadı — ${tur.ay} ay kuralını elle kontrol edin` : ''}${vergiSatir}`;
  if (!unvan) return `${head}\n\n⚠️ Firma unvanı okunamadı — yüklenmedi.`;
  const map = await dtoMap();
  const kim = kimlikSync(unvan, json.odaSicilNo, map);
  // Önce firmaya kaydet (sonradan açılan başvurular buradan alır)
  let kayit = kim.sicil ? `\n🔖 Oda sicil no: ${kim.sicil}${kim.dto ? '' : ' · DTO listesinde yok → yeni firma olarak eklendi'}` : (kim.dto ? '' : '\n🆕 DTO listesinde yok → yeni firma olarak eklendi');
  if (crmStore) {
    try { const k = await firmaBelgesiKaydet({ db, json, file, crmStore, kim }); if (k) kayit += `\n🗄 Firma belgelerine kaydedildi — bu firmadan yeni açılan başvurulara otomatik eklenir${eskiMi ? ' (güncel olmadığı için yeni başvurulara eklenmez)' : ''}`; }
    catch (e) { console.error('[firma] kayıt:', e); kayit += '\n⚠️ Firma belgelerine kaydedilemedi'; }
  }

  const custs = (await db.collection('customers').get()).docs.map(d => ({ ...d.data(), _docId: d.id }));
  // Aynı firma: sicil/isim anahtarı aynı (DTO listesinden seçilmiş firma) ya da unvan benzer (elle yazılmış)
  const firmaCust = custs.filter(c => { const f = c.companyName || c.company || ''; return f && (kimlikSync(f, '', map).key === kim.key || firmaUyar(unvan, f)); });
  const ids = new Set(firmaCust.flatMap(c => [String(c._docId), c.id != null ? String(c.id) : '']).filter(Boolean));
  const visas = ids.size ? (await db.collection('visa_applications').get()).docs.map(d => ({ ...d.data() })).filter(v => !closed(v) && ids.has(String(v.customerId))) : [];
  if (!visas.length) {
    const kisi = firmaCust.slice(0, 5).map(c => `${c.firstName || ''} ${c.lastName || ''}`.trim()).filter(Boolean);
    return `${head}${kayit}\n\nℹ️ ${firmaCust.length ? `Bu firmadan ${firmaCust.length} müşteri var (${esc(kisi.map(titleCaseTr).join(', '))}) ama açık vize başvurusu yok` : 'CRM\'de bu firmadan müşteri bulunamadı (müşteri kartlarında firma adı boş ya da farklı olabilir)'} — şimdilik hiçbir başvuruya yüklenmedi.`;
  }
  const lines = [];
  for (const v of visas.slice(0, 15)) {
    const nm = esc(titleCaseTr(v.customerName || ''));
    const veId = veIdOf(v.evrakLink);
    if (!veId) { lines.push(`⚠️ ${nm} — Vize Evrak linki yok, yüklenmedi`); continue; }
    if (!vdb) { lines.push(`⚠️ ${nm} — Vize Evrak bağlantısı yok`); continue; }
    try {
      const r = await veYukle({ vdb, veUpload, veId, buf: file.buf, mime: file.mime, slots: tur.slots, yeniAd: `${tur.ad} (Telegram)`, not: `Telegram botu: ${tur.ad}${eskiMi ? ' — güncel değil!' : ''}`, dosyaAd: tur.dosya, kaynak: 'basvuru_sahibi', degistir: 'hep' });
      lines.push(r.ok ? `✅ ${nm} — yüklendi (kontrol bekliyor)` : `⚠️ ${nm} — ${r.text.replace(/^⚠️\s*/, '')}`);
    } catch (e) { console.error('[sirket] Vize Evrak:', e); lines.push(`⚠️ ${nm} — yüklenemedi: ${esc(String(e.message || e).slice(0, 80))}`); }
  }
  if (visas.length > 15) lines.push(`… ve ${visas.length - 15} başvuru daha (elle yükleyin)`);
  return `${head}${kayit}\n\n📤 Firmadaki açık başvurular (${visas.length}):\n${lines.join('\n')}`;
};

module.exports = { vergiBeklenenYil, turOfText, readFromText, handleSirketBelge, firmaUyar, firmaKey, firmaBelgeleriniEkle, setDtoLoader, unvanNorm, PROMPT };
