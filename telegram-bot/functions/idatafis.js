// ===== 🧾 iDATA teslim fişi (gruba atılan fotoğraf) =====
// Fişte: BAŞVURU TAKİP NO (S4092386), başvuru/seyahat tarihi, ad, soyad, pasaport no. Bot:
//   1) kişiyi bulur: pasaport no → müşteri kartı; yoksa ad-soyad (Türkçe harf duyarsız)
//   2) o kişinin AÇIK vize başvurusunu bulur (tek başvuru olmalı; birden çoksa başvuru tarihine en yakını, yine belirsizse yazmaz)
//   3) başvuruya yazar: takipNo, fiş görseli (idataFisUrl), muhtemel seyahat tarihi (boşsa). Ücret YAZILMAZ, durum DEĞİŞMEZ.
// Takip no yazılınca iDATA'nın "Bilgilendirme <no>" mailleri (pasaport geldi / teslim edildi) bu başvuruyla eşleşir (gelenmail.js).
const { normTr, titleCaseTr, dmy } = require('./tr');

const parseArr = (v) => { if (Array.isArray(v)) return v; try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };
const closed = (v) => /onay|red|iptal/.test(normTr(v.status));
const full = (c) => `${c.firstName || ''} ${c.lastName || ''}`;
const nameKey = (s) => normTr(s).split(/\s+/).filter(Boolean).sort().join(' ');
const ymdOk = (x) => /^\d{4}-\d{2}-\d{2}$/.test(String(x || ''));

// Fişte tarih GG/AA/YYYY; yapay zekâ bazen gün-ay'ı karıştırıyor (01/12/2026 → 2026-01-12).
// Başvuru tarihi fişin atıldığı günden çok eskiyse ve gün-ay yer değiştirince son 45 güne düşüyorsa düzeltilir.
const fixSwap = (ymd, now = new Date()) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
  if (!m || +m[3] > 12) return ymd;
  const day = 86400000, t = (s) => new Date(s + 'T12:00:00Z').getTime(), n = now.getTime();
  const sw = `${m[1]}-${m[3]}-${m[2]}`;
  const recent = (x) => x <= n + day && x >= n - 45 * day;
  return !recent(t(ymd)) && recent(t(sw)) ? sw : ymd;
};
const normalizeFis = (json) => {
  const takip = String(json.takipNo || '').toUpperCase().replace(/\s+/g, '');
  return { ...json, takipNo: takip, passportNo: String(json.passportNo || '').toUpperCase().replace(/\s+/g, ''), basvuruTarihi: fixSwap(json.basvuruTarihi) };
};

// cache: toplu fişte müşteri/başvuru listeleri bir kez okunur ({ custs, visas }) — her fişte baştan okumak süre sınırını aşıyordu
const handleIdataFis = async ({ db, json, b64, toStorage, cache }) => {
  const j = normalizeFis(json);
  const kim = titleCaseTr(`${j.firstName || ''} ${j.lastName || ''}`.trim()) || '—';
  const head = `🧾 *iDATA teslim fişi*\n👤 ${kim}${j.passportNo ? ` · 📘 ${j.passportNo}` : ''}\n🔢 Takip no: *${j.takipNo || '?'}*${ymdOk(j.basvuruTarihi) ? `\n📅 Başvuru: ${dmy(j.basvuruTarihi)}` : ''}${ymdOk(j.seyahatTarihi) ? ` · Seyahat: ${dmy(j.seyahatTarihi)}` : ''}`;
  if (!/^[A-Z]?\d{5,10}$/.test(j.takipNo)) return `${head}\n\n⚠️ Başvuru takip numarası okunamadı — kaydedilmedi. Fişi düz ve net çekip tekrar gönderin.`;

  // 1) Müşteri
  const custs = cache?.custs || (await db.collection('customers').get()).docs.map(d => ({ ...d.data(), _docId: d.id }));
  let cs = j.passportNo ? custs.filter(c => parseArr(c.passports).some(p => String(p.passportNo || '').toUpperCase() === j.passportNo)) : [];
  if (!cs.length && j.firstName && j.lastName) cs = custs.filter(c => nameKey(full(c)) === nameKey(`${j.firstName} ${j.lastName}`));
  const ids = new Set(cs.flatMap(c => [String(c._docId), c.id != null ? String(c.id) : '']).filter(Boolean));

  let benzer = [];
  // 2) Açık başvuru (müşteri bağlantısı; müşteri yoksa başvurudaki ad)
  const visas = cache?.visas || (await db.collection('visa_applications').get()).docs.map(d => ({ ...d.data(), _ref: d.ref }));
  const sameTakip = visas.filter(v => v.takipNo && String(v.takipNo).replace(/\D/g, '') === j.takipNo.replace(/\D/g, ''));
  let cand = sameTakip.length === 1 ? sameTakip
    : visas.filter(v => !closed(v) && (ids.size ? ids.has(String(v.customerId)) : nameKey(v.customerName) === nameKey(`${j.firstName} ${j.lastName}`)));
  // Ad birebir tutmadıysa (fişte "SEMA SENGUL TOKATLI", CRM'de "Sema Tokatlı" ya da başvuru müşteriye bağlı değil):
  // iDATA mailindeki gibi yakın ad — ikinci ad / ek soyad / tek harf farkı; yalnız açık başvurular (gelenmail.matchVisas)
  let yakin = false;
  if (!cand.length && j.firstName && j.lastName) {
    const { matchVisas, similarVisas } = require('./gelenmail');
    const row = { name: `${j.firstName} ${j.lastName}`, pnr: '', purpose: '' };
    // Yakın adda yanlış kişiye yazmamak için iki şart (ör. fişte "Sema Sengul Tokatli", CRM'de ayrıca "Sema Şengül" var):
    //  1) soyad tutmalı: fişteki soyadı = CRM adının son kelimesi
    //  2) CRM'deki müşterinin pasaport no'su varsa fiştekiyle aynı olmalı
    const soyad = normTr(j.lastName).split(/\s+/).filter(Boolean).pop() || '';
    const byId = new Map(custs.flatMap(c => [[String(c._docId), c], ...(c.id != null ? [[String(c.id), c]] : [])]));
    const ok = (v) => {
      if (!soyad || normTr(v.customerName).split(/\s+/).filter(Boolean).pop() !== soyad) return false;
      const c = byId.get(String(v.customerId));
      const nos = c ? parseArr(c.passports).map(p => String(p.passportNo || '').toUpperCase()).filter(Boolean) : [];
      return !j.passportNo || !nos.length || nos.includes(j.passportNo);
    };
    const all = matchVisas(row, visas);
    const hits = all.filter(ok);
    if (hits.length) { cand = hits; yakin = !!all.yakin; }
    else benzer = similarVisas(row, visas);
  }
  if (cand.length > 1 && ymdOk(j.basvuruTarihi)) {
    const t = new Date(j.basvuruTarihi).getTime();
    const dist = (v) => { const d = String(v.appointmentDate || v.applicationDate || '').slice(0, 10); return ymdOk(d) ? Math.abs(new Date(d).getTime() - t) : Infinity; };
    const best = Math.min(...cand.map(dist));
    const near = cand.filter(v => dist(v) === best && best <= 3 * 86400000); // randevu günü ±3 gün
    if (near.length === 1) cand = near;
  }
  if (cand.length !== 1) {
    const why = !cs.length && !cand.length ? 'CRM\'de bu kişi bulunamadı' : cand.length ? `${cand.length} açık başvuru var, hangisi olduğu belli değil` : 'açık vize başvurusu bulunamadı';
    const list = (cand.length ? cand : benzer).slice(0, 4).map(x => `• ${titleCaseTr(x.customerName || '')} (${x.visaDuration || x.country || 'vize'}${x.status ? `, ${x.status}` : ''})`).join('\n');
    return `${head}\n\n⚠️ ${why} — kaydedilmedi. Takip numarasını başvurunun "Başvuru Takip No" alanına elle girin.${list ? `\n${cand.length ? 'Adaylar' : 'Benzer adlı açık başvurular'}:\n${list}` : ''}`;
  }
  const v = cand[0];

  // 3) Yaz — fiş görseli saklanır (pasaport bu fişle teslim alınır)
  const url = await toStorage(b64, `idatafis_${j.takipNo}`);
  const patch = { takipNo: j.takipNo, idataFisUrl: url, idataFisAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  if (ymdOk(j.seyahatTarihi) && !v.travelStart) patch.travelStart = j.seyahatTarihi;
  const eski = v.takipNo && String(v.takipNo) !== j.takipNo ? `\n🔄 önceki takip no: ${v.takipNo}` : '';
  // Pasaport zaten iDATA'ya gelmiş ama takip no CRM'de olmadığı için kimseyle eşleşmemiş olabilir (gelenmail.js → idata_bekleyen)
  let geldiNote = '';
  try {
    const bRef = db.collection('idata_bekleyen').doc(j.takipNo.replace(/\D/g, ''));
    const b = (await bRef.get()).data();
    if (b && b.tip === 'geldi') { patch.idataPasaport = 'geldi'; patch.idataGeldiAt = b.at || patch.idataFisAt; geldiNote = `\n🛂 *Pasaportu teslim alabilirsiniz* — iDATA'ya ${dmy(String(b.at || '').slice(0, 10))} tarihinde gelmiş`; await bRef.delete(); }
  } catch (e) { console.warn('[idatafis] bekleyen:', e.message); }
  // Başvuru reddedilmişse bu görsel çoğu zaman ret mektubu + etiketli pasaporttur → ret belgesi olarak da saklanır
  const redMi = /(^|\s)red/.test(normTr(v.status));
  if (redMi) { patch.retBelgeUrl = url; if (!v.resultAt) patch.resultAt = patch.idataFisAt; }
  await v._ref.set(patch, { merge: true });
  if (cache) Object.assign(v, patch); // aynı toplu PDF'te sonraki fişler güncel veriyi görsün
  // Başlıkta CRM'deki yazım (ad-soyad sırası ve Türkçe harf doğru)
  return `${head.replace(`👤 ${kim}`, `👤 ${titleCaseTr(v.customerName || kim)}`)}\n\n${yakin ? `🔎 Ad birebir değil: fişte "${kim}", CRM'de "${titleCaseTr(v.customerName || '')}" — doğru kişi mi kontrol edin\n` : ''}✅ *${titleCaseTr(v.customerName || kim)}* başvurusuna işlendi (${v.visaDuration || v.country || 'vize'}${v.status ? `, ${v.status}` : ''})${geldiNote}\n📎 ${redMi ? 'Görüntü ret mektubu olarak da saklandı' : 'Fiş görüntüsü saklandı'}${patch.travelStart ? `\n✈️ Muhtemel seyahat: ${dmy(patch.travelStart)}` : ''}${eski}\nℹ️ Pasaport iDATA'ya gelince/teslim edilince mailden otomatik haber verilir.`;
};

module.exports = { handleIdataFis, normalizeFis };
