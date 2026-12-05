// ===== 👤 Kişisel e-Devlet belgeleri (gruba atılan PDF) =====
// Yerleşim yeri (ikametgâh) belgesi, SGK tescil ve hizmet dökümü, nüfus kayıt örneği. Hepsinde T.C. KİMLİK NO yazar →
// kişi isimle değil TC ile bulunur (CRM müşteri kartı tcKimlik). Yapay zekâ gerekmez: e-Devlet PDF'i metinlidir.
// Kişinin açık vize başvurularının Vize Evrak kaydında ilgili satıra yüklenir ("kontrol bekliyor").
// Vize Evrak kuralı (evrakData.js sureli): randevu/teslim tarihinden EN FAZLA 14 GÜN önce alınmış olmalı → randevu
// girilmişse kontrol edilir, eskiyse uyarılır (yine yüklenir — vizeci karar verir).
const { normTr, titleCaseTr, dmy } = require('./tr');
const { veIdOf, veYukle } = require('./fuarkart');

const esc = (s) => String(s == null ? '' : s).replace(/[_*`[]/g, '\\$&');
const closed = (v) => /onay|red|iptal/.test(normTr(v.status));
const SURE_GUN = 14;

const TURLER = {
  ikametgah: { ad: 'Yerleşim yeri (ikametgâh) belgesi', slots: ['ikametgah'], dosya: 'ikametgah' },
  sgk: { ad: 'SGK hizmet dökümü', slots: ['sgk_dokumu'], dosya: 'sgk_dokumu' },
  nufus: { ad: 'Nüfus kayıt örneği', slots: ['nufus_kayit'], dosya: 'nufus_kayit' },
};

const turOfText = (text) => {
  const t = normTr(text);
  if (/yerlesim yeri ve diger adres belgesi|yerlesim yeri belgesi/.test(t)) return 'ikametgah';
  if (/hizmet dokumu|tescil ve hizmet/.test(t) && /sosyal guvenlik/.test(t)) return 'sgk';
  if (/nufus kayit ornegi/.test(t)) return 'nufus';
  return null;
};

const isValidTc = (tc) => {
  const t = String(tc || '');
  if (!/^[1-9]\d{10}$/.test(t)) return false;
  const d = t.split('').map(Number);
  const d10 = ((d[0] + d[2] + d[4] + d[6] + d[8]) * 7 - (d[1] + d[3] + d[5] + d[7])) % 10;
  return ((d10 + 10) % 10) === d[9] && d.slice(0, 10).reduce((a, b) => a + b, 0) % 10 === d[10];
};
// Metindeki geçerli TC'ler (SGK dökümünde sicil no'lar da var — yalnız TC algoritmasına uyanlar)
const tcsOf = (text) => [...new Set((String(text).match(/(?<!\d)[1-9]\d{10}(?!\d)/g) || []).filter(isValidTc))];
// Belgenin SAHİBİ: nüfus kayıt örneğinde bütün ailenin TC'si var (anne, baba, eş, çocuk) — yanlış kişiye gitmesin.
// e-Devlet ibaresi "… 422xxxxx152 T.C. KİMLİK NUMARALI KİŞİNİN TALEBİ DOĞRULTUSUNDA…" ya da tabloda "Kendisi 422…"
const sahipTc = (text) => {
  const t = normTr(String(text).replace(/\s+/g, ' '));
  const a = /(\d{11}) t\.? ?c\.? kimlik numarali kisinin talebi/.exec(t);
  if (a && isValidTc(a[1])) return a[1];
  const b = /kendisi ?(\d{11})/.exec(t);
  if (b && isValidTc(b[1])) return b[1];
  const all = tcsOf(text);
  return all.length === 1 ? all[0] : ''; // tek TC varsa o; birden çoksa ve sahip bulunamadıysa tahmin edilmez
};
const ymd = (dmyStr) => { const m = /(\d{2})\.(\d{2})\.(\d{4})/.exec(dmyStr || ''); return m ? `${m[3]}-${m[2]}-${m[1]}` : ''; };
// Belgenin alındığı gün: "… 01.12.2026 TARİHİNDE ALINMIŞ" (ikametgâh) ya da ilk tarih (SGK yazısının tarihi)
const tarihOf = (text) => {
  const t = String(text).replace(/\s+/g, ' ');
  const m = /(\d{2}\.\d{2}\.\d{4}) tarihinde alinmis/.exec(normTr(t)); // sabit e-Devlet ibaresi (Türkçe harf duyarsız)
  if (m) return ymd(m[1]);
  const all = (t.match(/\d{2}\.\d{2}\.\d{4}/g) || []).map(ymd).filter(x => x >= '2020-01-01');
  return all[0] || '';
};
const gunFarki = (a, b) => Math.round((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 86400000);

// ===== 👨‍👩‍👧 Nüfus kayıt örneğinden aile =====
// Tablodaki yakınlar (Babası, Annesi, Eşi, Oğlu, Kızı, Kardeşi) okunur: CRM'de TC ile varsa bağlanır, yoksa müşteri kartı açılır.
// Ölmüş kişiye kart açılmaz. Yapay zekânın okuduğu TC belgede birebir geçmeli ve TC algoritmasına uymalı; ad-soyad belgede geçmeli.
const YAKIN = [[/^(babasi|annesi)$/, 'Anne/Baba'], [/^esi$/, 'Eş'], [/^(oglu|kizi|cocugu)$/, 'Çocuk'], [/kardesi$/, 'Kardeş']];
const INV = { 'Eş': 'Eş', 'Çocuk': 'Anne/Baba', 'Anne/Baba': 'Çocuk', 'Kardeş': 'Kardeş' };
const NUFUS_PROMPT = `Bu bir nufus kayit ornegi metni. Tablodaki HER kisiyi cikar. SADECE gecerli JSON:
{"kisiler":[{"yakinlik":"Kendisi|Babası|Annesi|Eşi|Oğlu|Kızı|Kardeşi|…","tc":"","ad":"","soyad":"","cinsiyet":"E|K","dogumYeri":"","dogumTarihi":"YYYY-MM-DD","olu":false}]}
- Metinde alanlar bitisik olabilir: "RAŞİT ŞAMAORHANÜMMÜ" = ad RAŞİT, soyad ŞAMA, baba ORHAN, ana ÜMMÜ. Baba/ana adini AD yapma.
- olu: "Ölüm:" yaninda tarih varsa true, "SAĞ" ise false. Turkce harfleri aynen yaz. TC'yi metinden birebir kopyala.`;

const nufusAile = async ({ db, ai, key, text, sahip, genId, placeTr = (x) => x }) => {
  const raw = await ai(key, [{ role: 'user', content: `METIN:\n${String(text).slice(0, 12000)}\n\n${NUFUS_PROMPT}` }], 1500);
  let kisiler = [];
  try { const m = String(raw || '').replace(/```json|```/g, '').match(/\{[\s\S]*\}/); kisiler = (m ? JSON.parse(m[0]).kisiler : []) || []; } catch { kisiler = []; }
  const metin = String(text).replace(/\s+/g, '');
  const metinN = normTr(text).replace(/\s+/g, '');
  const custs = (await db.collection('customers').get()).docs.map(d => ({ ...d.data(), _docId: d.id }));
  const key_ = (c) => String(c.id ?? c._docId);
  const sahipKey = key_(sahip);
  const famOf = (c) => (Array.isArray(c.family) ? c.family : []).filter(f => f && f.id);
  const writes = new Map(); // key → { ref, family }
  const famGet = (c) => writes.has(key_(c)) ? writes.get(key_(c)).family : famOf(c);
  const link = (a, b, rel) => {
    for (const [x, y, r] of [[a, b, rel], [b, a, INV[rel] || 'Diğer']]) {
      const f = famGet(x);
      if (f.some(z => String(z.id) === key_(y))) continue;
      writes.set(key_(x), { ref: db.collection('customers').doc(String(x._docId || x.id)), family: [...f, { id: key_(y), rel: r }] });
    }
  };
  const out = [], bag = [];
  for (const k of kisiler) {
    const yak = normTr(k.yakinlik || '').replace(/\s+/g, ' ').trim();
    const rel = (YAKIN.find(([re]) => re.test(yak)) || [])[1];
    if (!rel) continue; // Kendisi ya da uzak akraba
    const tc = String(k.tc || '').replace(/\D/g, '');
    const adOk = k.ad && k.soyad && metinN.includes(normTr(k.ad).replace(/\s+/g, '')) && metinN.includes(normTr(k.soyad).replace(/\s+/g, ''));
    if (!isValidTc(tc) || !metin.includes(tc) || !adOk) { out.push(`⚠️ ${esc(k.yakinlik || '?')}: okunamadı — atlandı`); continue; }
    const ad = titleCaseTr(`${k.ad} ${k.soyad}`);
    let c = custs.find(x => String(x.tcKimlik || '').trim() === tc);
    if (!c) {
      if (k.olu) { out.push(`🕊 ${esc(k.yakinlik)}: ${esc(ad)} — vefat etmiş, kart açılmadı`); continue; }
      const id = genId();
      const birth = /^\d{4}-\d{2}-\d{2}$/.test(k.dogumTarihi || '') ? k.dogumTarihi : '';
      // e-Devlet nüfus kaydı İ/ı ayrımı yapar (belgede İ geçiyorsa "ASLIHAN"daki I = ı) → belge düzeyinde karar (CLAUDE.md §2: ayrım tüm metinde aranır)
      const { namePairForSave } = require('./tr');
      const cap = (x) => String(x || '').trim().split(/\s+/).map(w => w.toLocaleLowerCase('tr-TR')).map(w => w.charAt(0).toLocaleUpperCase('tr-TR') + w.slice(1)).join(' ');
      const [fn, ln] = /[İı]/.test(text) ? [cap(k.ad), cap(k.soyad)] : namePairForSave(k.ad, k.soyad);
      c = { id, _docId: String(id), firstName: fn, lastName: ln, tcKimlik: tc, birthDate: birth, birthPlace: k.dogumYeri ? placeTr(k.dogumYeri) : '', gender: k.cinsiyet === 'K' ? 'Kadın' : k.cinsiyet === 'E' ? 'Erkek' : '',
        phone: '', email: '', city: '', sector: '', companyName: '', notes: `Nüfus kaydından (${titleCaseTr(`${sahip.firstName || ''} ${sahip.lastName || ''}`)} — ${k.yakinlik})`, tkMemberNo: '', tags: '[]', activities: '[]',
        passports: '[]', schengenVisas: '[]', usaVisa: '{}', verified: false, family: [], createdBy: 'Telegram Bot (nüfus kaydı)', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      const { _docId, ...rec } = c;
      await db.collection('customers').doc(String(id)).set(rec);
      custs.push(c);
      out.push(`🆕 ${esc(k.yakinlik)}: ${esc(ad)} — müşteri kartı açıldı`);
    } else out.push(`🔗 ${esc(k.yakinlik)}: ${esc(titleCaseTr(`${c.firstName || ''} ${c.lastName || ''}`))} — kayıtlıydı, bağlandı`);
    if (key_(c) !== sahipKey) { link(sahip, c, rel); bag.push([c, rel]); }
  }
  // Eşin de çocuğu, çocuklar birbirinin kardeşi (CRM'de "Eksik bağlantı" kalmasın)
  const esler = bag.filter(([, r]) => r === 'Eş').map(([x]) => x), cocuklar = bag.filter(([, r]) => r === 'Çocuk').map(([x]) => x);
  esler.forEach(e => cocuklar.forEach(ch => link(e, ch, 'Çocuk')));
  cocuklar.forEach((x, i) => cocuklar.slice(i + 1).forEach(y => link(x, y, 'Kardeş')));
  for (const w of writes.values()) await w.ref.set({ family: w.family, updatedAt: new Date().toISOString() }, { merge: true });
  return out;
};

const handleKisiBelge = async ({ db, vdb, veUpload, text, tur, file, ai, key, genId, placeTr }) => {
  const T = TURLER[tur];
  const tarih = tarihOf(text);
  const head = `👤 *${T.ad}*${tarih ? `\n📅 Alındığı gün: ${dmy(tarih)}` : ''}`;
  const sahip = sahipTc(text);
  const tcs = sahip ? [sahip] : [];
  if (!tcs.length) return `${head}\n\n⚠️ Belgenin sahibinin T.C. kimlik no'su okunamadı${tcsOf(text).length > 1 ? ' (belgede birden çok kişi var)' : ''} — Vize Evrak'a elle yükleyin.`;
  const custs = (await db.collection('customers').get()).docs.map(d => ({ ...d.data(), _docId: d.id }));
  const cs = custs.filter(c => tcs.includes(String(c.tcKimlik || '').trim()));
  const tcGizli = (t) => `${t.slice(0, 3)}•••••${t.slice(8)}`; // '*' Telegram Markdown'ı bozar (mesaj hiç gitmiyordu)
  if (!cs.length) return `${head}\n🆔 TC ${tcGizli(tcs[0])}\n\n⚠️ Bu TC ile CRM'de müşteri yok (müşteri kartında TC boş olabilir) — yüklenmedi.`;
  const c = cs[0];
  const ad = `${c.firstName || ''} ${c.lastName || ''}`.trim();
  const ids = new Set(cs.flatMap(x => [String(x._docId), x.id != null ? String(x.id) : '']).filter(Boolean));
  const visas = (await db.collection('visa_applications').get()).docs.map(d => d.data()).filter(v => !closed(v) && ids.has(String(v.customerId)));
  let h2 = `${head}\n👤 ${esc(titleCaseTr(ad))} · TC ${tcGizli(String(c.tcKimlik))}`;
  if (tur === 'nufus' && ai && genId) {
    try { const a = await nufusAile({ db, ai, key, text, sahip: c, genId, placeTr }); if (a.length) h2 += `\n\n👨‍👩‍👧 *Aile (nüfus kaydından)*\n${a.join('\n')}`; }
    catch (e) { console.error('[nufus] aile:', e); h2 += '\n\n⚠️ Aile bilgileri işlenemedi'; }
  }
  if (!visas.length) return `${h2}\n\n⚠️ Açık vize başvurusu yok — Vize Evrak'a yüklenmedi.`;
  const lines = [];
  for (const v of visas.slice(0, 5)) {
    const nm = `${esc(v.visaDuration || v.country || 'vize')}`;
    // 14 gün kuralı (randevu girilmişse)
    const randevu = String(v.appointmentDate || '').slice(0, 10);
    let sure = '';
    if (tarih && /^\d{4}-\d{2}-\d{2}$/.test(randevu)) {
      const f = gunFarki(tarih, randevu);
      sure = f > SURE_GUN ? ` ⚠️ randevudan ${f} gün önce alınmış (en fazla ${SURE_GUN}) — ${dmy(randevu)} randevusuna yakın yeniden alın` : ' ✅ 14 gün kuralına uygun';
    } else if (tarih) sure = ' · randevu girilmemiş, 14 gün kuralı randevuya göre kontrol edilecek';
    const veId = veIdOf(v.evrakLink);
    if (!veId) { lines.push(`⚠️ ${nm} — Vize Evrak linki yok, yüklenmedi`); continue; }
    if (!vdb) { lines.push(`⚠️ ${nm} — Vize Evrak bağlantısı yok`); continue; }
    try {
      const r = await veYukle({ vdb, veUpload, veId, buf: file.buf, mime: file.mime, slots: T.slots, yeniAd: `${T.ad} (Telegram)`, not: `Telegram botu${tarih ? ` — ${dmy(tarih)} tarihli` : ''}`, dosyaAd: T.dosya, degistir: 'hep' });
      lines.push(r.ok ? `✅ ${nm} — Vize Evrak'a yüklendi (kontrol bekliyor)${sure}` : `⚠️ ${nm} — ${r.text.replace(/^⚠️\s*/, '')}`);
    } catch (e) { console.error('[kisi] Vize Evrak:', e); lines.push(`⚠️ ${nm} — yüklenemedi: ${esc(String(e.message || e).slice(0, 80))}`); }
  }
  return `${h2}\n\n${lines.join('\n')}`;
};

// ===== 🩺 Seyahat sağlık sigortası sertifikası (PDF) =====
// TC maskeli ("55492******") ve bir poliçede birden çok sigortalı olabilir → kişi: ad soyad (sırasız) + doğum tarihi / TC'nin ilk haneleri.
// Vize Evrak "Schengen seyahat sağlık sigortası" satırına; seyahat tarihleri başvuruda boşsa sigorta tarihleri yazılır;
// başvuruda seyahat tarihi varsa kapsıyor mu, Schengen için teminat en az 30.000 € mu kontrol edilir.
const isSigorta = (text) => /seyahat saglik sigorta|travel health insurance|seyahat sigortasi/.test(normTr(text)) && /sigortali|insured/.test(normTr(text));
const sigortaOku = (text) => {
  const t = String(text).replace(/\s+/g, ' ');
  const d = (g, a, y) => `${y}-${a}-${g}`;
  const p = /(\d{2})\/(\d{2})\/(\d{4})-\d{2}:\d{2}\s*-\s*:?\s*(\d{2})\/(\d{2})\/(\d{4})/.exec(t);
  const kisiler = [];
  const re = /([A-ZÇĞİÖŞÜ][A-ZÇĞİÖŞÜ'. -]{3,60}?)\s+(\d{3,8})\*{2,}\s*(\d{2})\/(\d{2})\/(\d{4})/g;
  let m;
  while ((m = re.exec(t))) kisiler.push({ ad: m[1].replace(/^(SOYADI\/SURNAME|SURNAME|SOYADI)\s*/, '').trim(), tcBas: m[2], dogum: d(m[3], m[4], m[5]) });
  const tutarlar = (t.match(/\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{2})?/g) || []).map(x => parseFloat(x.replace(/[.,](\d{3})/g, '$1').replace(',', '.'))).filter(n => n >= 1000);
  return { bas: p ? d(p[1], p[2], p[3]) : '', bit: p ? d(p[4], p[5], p[6]) : '', schengen: /schengen/.test(normTr(t)), teminat: tutarlar.length ? Math.max(...tutarlar) : 0, kisiler };
};
const sirasiz = (x) => normTr(x).split(/\s+/).filter(Boolean).sort().join(' ');
const handleSigorta = async ({ db, vdb, veUpload, text, file }) => {
  const s0 = sigortaOku(text);
  const head = `🩺 *Seyahat sağlık sigortası*${s0.bas ? `\n🗓 ${dmy(s0.bas)} – ${dmy(s0.bit)}${s0.schengen ? ' · Schengen' : ''}` : ''}${s0.teminat ? `\n💶 Teminat: ${s0.teminat.toLocaleString('tr-TR')} €${s0.schengen && s0.teminat < 30000 ? ' ⚠️ Schengen için en az 30.000 € olmalı' : ''}` : ''}`;
  if (!s0.kisiler.length) return `${head}\n\n⚠️ Sigortalı kişi okunamadı — Vize Evrak'a elle yükleyin.`;
  const custs = (await db.collection('customers').get()).docs.map(d => ({ ...d.data(), _docId: d.id }));
  const visasAll = (await db.collection('visa_applications').get()).docs.map(d => d.data());
  const lines = [];
  for (const k of s0.kisiler.slice(0, 10)) {
    const ad = titleCaseTr(k.ad);
    // Ad tutmalı; doğum tarihi ya da TC'nin ilk haneleri de tutmalı (kayıtta varsa) — aynı adlı başka müşteriye gitmesin
    const cs = custs.filter(c => sirasiz(`${c.firstName || ''} ${c.lastName || ''}`) === sirasiz(k.ad))
      .filter(c => (!c.birthDate || String(c.birthDate).slice(0, 10) === k.dogum) && (!c.tcKimlik || String(c.tcKimlik).startsWith(k.tcBas)));
    if (cs.length !== 1) { lines.push(`⚠️ ${esc(ad)} — ${cs.length ? 'birden çok müşteri eşleşti' : 'CRM\'de bulunamadı (ad / doğum tarihi)'}, yüklenmedi`); continue; }
    const c = cs[0];
    const ids = new Set([String(c._docId), c.id != null ? String(c.id) : ''].filter(Boolean));
    let visas = visasAll.filter(v => !closed(v) && ids.has(String(v.customerId)));
    if (s0.schengen && visas.length > 1) { const sc = visas.filter(v => (v.categoryId || v.category || 'schengen') === 'schengen'); if (sc.length) visas = sc; }
    if (!visas.length) { lines.push(`⚠️ ${esc(ad)} — açık vize başvurusu yok`); continue; }
    for (const v of visas.slice(0, 3)) {
      const nm = `${esc(ad)} · ${esc(v.visaDuration || v.country || 'vize')}`;
      // Kapsam: başvurudaki seyahat tarihleri sigorta içinde mi
      let kapsam = '';
      if (s0.bas && v.travelStart && v.travelEnd) kapsam = (s0.bas <= v.travelStart && s0.bit >= v.travelEnd) ? ' ✅ seyahat tarihlerini kapsıyor' : ` ⚠️ seyahat ${dmy(v.travelStart)}–${dmy(v.travelEnd)}, sigorta kapsamıyor`;
      else if (s0.bas && !v.travelStart) {
        try { const snap = await db.collection('visa_applications').where('customerId', '==', v.customerId).get(); const r = snap.docs.find(x => x.data().id === v.id || x.id === String(v.id)); if (r) { await r.ref.set({ travelStart: s0.bas, travelEnd: s0.bit, updatedAt: new Date().toISOString() }, { merge: true }); kapsam = ' · seyahat tarihleri sigortadan yazıldı'; } } catch (e) { console.warn('[sigorta] tarih:', e.message); }
      }
      const veId = veIdOf(v.evrakLink);
      if (!veId) { lines.push(`⚠️ ${nm} — Vize Evrak linki yok, yüklenmedi${kapsam}`); continue; }
      if (!vdb) { lines.push(`⚠️ ${nm} — Vize Evrak bağlantısı yok`); continue; }
      try {
        const r = await veYukle({ vdb, veUpload, veId, buf: file.buf, mime: file.mime, slots: ['seyahat_sigortasi'], yeniAd: 'Seyahat sağlık sigortası (Telegram)', not: `Telegram botu — ${s0.bas ? `${dmy(s0.bas)}–${dmy(s0.bit)}` : 'sigorta'}`, dosyaAd: 'seyahat_sigortasi', kaynak: 'paydos_tur', degistir: 'hep' });
        lines.push(r.ok ? `✅ ${nm} — Vize Evrak'a yüklendi${kapsam}` : `⚠️ ${nm} — ${r.text.replace(/^⚠️\s*/, '')}`);
      } catch (e) { console.error('[sigorta] Vize Evrak:', e); lines.push(`⚠️ ${nm} — yüklenemedi: ${esc(String(e.message || e).slice(0, 80))}`); }
    }
  }
  return `${head}\n\n${lines.join('\n')}`;
};

module.exports = { isSigorta, sigortaOku, handleSigorta, nufusAile, turOfText, tcsOf, sahipTc, tarihOf, handleKisiBelge, isValidTc };
