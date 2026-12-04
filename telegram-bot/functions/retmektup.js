// ===== ❌ Vize RET kararı (gruba atılan fotoğraf) =====
// Konsolosluğun ret mektubu (Ablehnungsbescheid / Refus de visa / Refusal…), çoğu zaman üstünde iDATA etiketli pasaportla.
// Bot kişiyi bulur ve AÇIK başvurusunu "Reddedildi" yapar:
//   1) etiketteki / mektuptaki başvuru takip no (S4098668) → aynı takip no'lu başvuru
//   2) pasaport no → müşteri kartı → açık başvurusu
//   3) ad (yalnız soyad da olabilir: "Frau TUGAL") → açık başvurular (gelenmail.matchVisas; soyad şartı)
// Yazılan: durum (ayarlardaki "Reddedildi" yazımı), resultAt (sonuç günü — vize süre analizi), ret gerekçeleri, mektup görseli.
// Onaylanmış başvuruya dokunulmaz (çelişki → uyarı). Tek aday yoksa yazmaz, adayları listeler.
const { normTr, titleCaseTr, dmy, statusLabels } = require('./tr');

const parseArr = (v) => { if (Array.isArray(v)) return v; try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };
const closed = (v) => /onay|red|iptal/.test(normTr(v.status));
const ymdOk = (x) => /^\d{4}-\d{2}-\d{2}$/.test(String(x || ''));
const digits = (s) => String(s || '').replace(/\D/g, '');
const lastWord = (s) => normTr(s).split(/\s+/).filter(Boolean).pop() || '';
const esc = (s) => String(s == null ? '' : s).replace(/[_*`[]/g, '\\$&');

const handleRetMektup = async ({ db, json, b64, toStorage }) => {
  const takip = String(json.takipNo || '').toUpperCase().replace(/\s+/g, '');
  const pno = String(json.passportNo || '').toUpperCase().replace(/\s+/g, '');
  const ad = `${json.firstName || ''} ${json.lastName || ''}`.replace(/\s+/g, ' ').trim();
  const reasons = (Array.isArray(json.reasons) ? json.reasons : []).map(x => String(x || '').trim()).filter(Boolean).slice(0, 8);
  // Başlıktaki isim: başvuru bulunursa CRM'deki yazım (doğru sıra + Türkçe harf); bulunamazsa okunan
  const headFor = (nm) => `❌ *Vize RET kararı*${json.country ? ` — ${esc(json.country)}` : ''}\n👤 ${esc(titleCaseTr(nm) || '—')}${pno ? ` · 📘 ${pno}` : ''}${takip ? `\n🔢 Takip no: ${takip}` : ''}${ymdOk(json.decisionDate) ? `\n📅 Karar: ${dmy(json.decisionDate)}` : ''}`;
  const head = headFor(ad);
  const reasonTxt = reasons.length ? `\n📝 Gerekçe: ${reasons.map(esc).join(' · ')}` : '\n📝 Gerekçe okunamadı (işaretli kutular görünmüyor olabilir)';

  const visas = (await db.collection('visa_applications').get()).docs.map(d => ({ ...d.data(), _ref: d.ref }));
  let cand = [], how = '';
  // 1) takip no — etiket fotoğrafında bir hane bozuk okunabiliyor ("S409/549": '/' aslında 7). Bozuk tek karakter varsa
  //    0-9 denenir; yalnız TEK başvuru tutarsa kabul edilir.
  const tNorm = takip.replace(/^[A-Z]/, '');
  const takipAdaylari = /^\d{5,10}$/.test(tNorm) ? [tNorm]
    : (/^\d+[^\d]\d+$/.test(tNorm) ? [...Array(10).keys()].map(d => tNorm.replace(/[^\d]/, String(d))) : []);
  if (takipAdaylari.length) {
    const hits = visas.filter(v => v.takipNo && takipAdaylari.includes(digits(v.takipNo)));
    if (takipAdaylari.length === 1 || hits.length === 1) { cand = hits; how = takipAdaylari.length > 1 ? `takip no (okunan ${takip} → ${hits[0]?.takipNo || '?'})` : 'takip no'; }
  }
  // 2) pasaport no → müşteri
  if (!cand.length && pno) {
    const custs = (await db.collection('customers').get()).docs.map(d => ({ ...d.data(), _docId: d.id }));
    const ids = new Set(custs.filter(c => parseArr(c.passports).some(p => String(p.passportNo || '').toUpperCase() === pno)).flatMap(c => [String(c._docId), c.id != null ? String(c.id) : '']).filter(Boolean));
    if (ids.size) { cand = visas.filter(v => !closed(v) && ids.has(String(v.customerId))); how = 'pasaport no'; }
  }
  // 3) ad — soyad tutmalı (yanlış kişiye ret yazılmasın)
  let benzer = [];
  if (!cand.length && json.lastName) {
    const { matchVisas, similarVisas } = require('./gelenmail');
    const row = { name: ad, pnr: '', purpose: json.country || '' };
    const soy = lastWord(json.lastName);
    // Ad/soyad yer değiştirmiş okunabiliyor (etikette "RAMAZAN TATLISU" → lastName RAMAZAN). matchVisas sırasız eşleştirir;
    // soyad şartı: CRM'deki soyad, okunan ad-soyad kelimelerinden biri olmalı
    const okunan = new Set(normTr(ad).split(/\s+/).filter(Boolean));
    if (json.firstName) cand = matchVisas(row, visas).filter(v => okunan.has(lastWord(v.customerName)));
    else cand = visas.filter(v => !closed(v) && lastWord(v.customerName) === soy && (!json.country || !v.country || normTr(v.country) === normTr(json.country)));
    how = 'ad';
    // Açık başvuru yoksa: CRM'de zaten Reddedildi yapılmış aynı adlı başvuru (sırasız tam ad) — mektup görseli ona eklenir
    if (!cand.length && json.firstName) {
      const key = (x) => normTr(x).split(/\s+/).filter(Boolean).sort().join(' ');
      cand = visas.filter(v => /(^|\s)red/.test(normTr(v.status)) && key(v.customerName) === key(ad));
      if (cand.length > 1) cand = cand.sort((a, b) => String(b.appointmentDate || b.createdAt || '').localeCompare(String(a.appointmentDate || a.createdAt || ''))).slice(0, 1); // en son başvuru
    }
    if (!cand.length) benzer = similarVisas(row, visas);
  }
  // Aynı kişinin birden çok başvurusu: açık olan tercih edilir
  if (cand.length > 1) { const open = cand.filter(v => !closed(v)); if (open.length) cand = open; }
  if (cand.length !== 1) {
    const list = (cand.length ? cand : benzer).slice(0, 4).map(x => `• ${esc(titleCaseTr(x.customerName || ''))} (${esc(x.country || x.visaDuration || 'vize')}${x.status ? `, ${esc(x.status)}` : ''})`).join('\n');
    return `${head}${reasonTxt}\n\n⚠️ ${cand.length ? `${cand.length} başvuru eşleşti, hangisi belli değil` : 'CRM\'de başvuru bulunamadı'} — durum değiştirilmedi, CRM'den elle "Reddedildi" yapın.${list ? `\n${cand.length ? 'Adaylar' : 'Benzer adlı açık başvurular'}:\n${list}` : ''}`;
  }
  const v = cand[0];
  const headV = headFor(v.customerName || ad);
  if (/onay/.test(normTr(v.status))) return `${headV}${reasonTxt}\n\n⚠️ *${esc(titleCaseTr(v.customerName))}* başvurusu CRM'de *${esc(v.status)}* görünüyor — ret mektubuyla çelişiyor, durum DEĞİŞTİRİLMEDİ. Kontrol edin.`;
  if (/(^|\s)red/.test(normTr(v.status))) {
    // Zaten Reddedildi: durum aynı kalır ama mektup görseli / gerekçe / sonuç günü eksikse yine saklanır
    const p2 = {};
    if (!v.resultAt) p2.resultAt = new Date().toISOString();
    if (reasons.length && !(Array.isArray(v.redReasons) && v.redReasons.length)) p2.redReasons = reasons;
    if (ymdOk(json.decisionDate) && !v.redDate) p2.redDate = json.decisionDate;
    if (takip && !v.takipNo) p2.takipNo = takip;
    try { p2.retBelgeUrl = await toStorage(b64, `ret_${digits(takip) || Date.now()}`); } catch (e) { console.warn('[ret] görsel:', e.message); }
    if (Object.keys(p2).length) await v._ref.set({ ...p2, updatedAt: new Date().toISOString() }, { merge: true });
    return `${headV}${reasonTxt}\n\nℹ️ *${esc(titleCaseTr(v.customerName))}* başvurusu zaten *${esc(v.status)}*${p2.retBelgeUrl ? `\n📎 Ret mektubu görseli başvuruya eklendi${v.retBelgeUrl ? ' (öncekinin yerine)' : ''}` : ''}${p2.redReasons ? '\n📝 Gerekçe kaydedildi' : ''}`;
  }

  const settings = (await db.collection('app_settings').doc('main').get()).data() || {};
  const lbl = statusLabels(settings, 'Reddedildi');
  const now = new Date().toISOString();
  const patch = { status: lbl.find(x => x !== 'Reddedildi') || 'Reddedildi', resultAt: v.resultAt || now, updatedAt: now };
  if (reasons.length) patch.redReasons = reasons;
  if (ymdOk(json.decisionDate)) patch.redDate = json.decisionDate;
  if (takip && !v.takipNo) patch.takipNo = takip;
  try { patch.retBelgeUrl = await toStorage(b64, `ret_${digits(takip) || Date.now()}`); } catch (e) { console.warn('[ret] görsel:', e.message); }
  await v._ref.set(patch, { merge: true });
  const sirasiz = (x) => normTr(x).split(/\s+/).filter(Boolean).sort().join(' ');
  const yakin = how === 'ad' && sirasiz(ad) !== sirasiz(v.customerName) ? `\n🔎 Ad birebir değil: mektupta "${esc(titleCaseTr(ad))}", CRM'de "${esc(titleCaseTr(v.customerName))}" — doğru kişi mi kontrol edin` : '';
  return `${headV}${reasonTxt}\n\n✅ *${esc(titleCaseTr(v.customerName))}* başvurusu *${esc(patch.status)}* yapıldı (${esc(v.country || v.visaDuration || 'vize')}, önceki: ${esc(v.status || '—')}; ${how} ile bulundu)${yakin}${patch.retBelgeUrl ? '\n📎 Ret mektubu görseli başvuruya eklendi' : ''}`;
};

module.exports = { handleRetMektup };
