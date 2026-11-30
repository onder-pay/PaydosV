// ===== 📅 VFS Global randevu onayı (PDF) =====
// Vizeci VFS sitesinden "Appointment Confirmation" PDF'ini indirip Telegram grubuna atar. Bot PDF'in METNİNİ okur (yapay zekâ yok):
//   randevu tarihi/saati, başvuru merkezi (ülke + şehir), her başvuru sahibi için ad ve randevu referansı (FRR39175487533/1).
// Kişi, iDATA randevu maili gibi eşleşir (gelenmail.matchVisas: aynı PNR → ad birebir → ad yakın; ülke uyumlu, kapanmamış başvuru).
// Tek aday varsa başvuruya yazılır: randevu tarihi + saati, PNR = randevu referansı, ofis = "VFS <şehir>", işlem = VFS (boşsa);
// durum "Atama/Randevu Bekliyor" ise "Evrak Topluyor" olur. Randevu mailini evrakmail.js gönderir (iDATA'daki gibi). Ücret yazılmaz.
// Pasaport numarası PDF'te yıldızlıdır (U2xxxxxx18) — eşleşmede kullanılmaz.
const { normTr, titleCaseTr, dmy, trHas, statusLabels, normEmail } = require('./tr');

const COUNTRIES = ['Fransa', 'İtalya', 'İspanya', 'Hollanda', 'Belçika', 'Avusturya', 'Yunanistan', 'Portekiz', 'Polonya', 'Çekya', 'Macaristan', 'İsviçre', 'Danimarka', 'İsveç', 'Norveç', 'Finlandiya', 'Almanya', 'Malta', 'Letonya', 'Litvanya', 'Estonya', 'Slovakya', 'Slovenya', 'Hırvatistan', 'Lüksemburg', 'İzlanda', 'İngiltere'];
const CITIES = ['İzmir', 'İstanbul', 'Ankara', 'Antalya', 'Bursa', 'Gaziantep', 'Trabzon', 'Adana', 'Edirne'];
const ymd = (d) => { const m = /(\d{1,2})[-./](\d{1,2})[-./](\d{4})/.exec(d || ''); return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : ''; };
const hm24 = (t) => {
  const m = /(\d{1,2}):(\d{2})\s*([ap]m)?/i.exec(t || '');
  if (!m) return '';
  let h = +m[1];
  const ap = (m[3] || '').toLowerCase();
  if (ap === 'pm' && h < 12) h += 12;
  if (ap === 'am' && h === 12) h = 0;
  return `${String(h).padStart(2, '0')}:${m[2]}`;
};

// Döner: null (VFS onayı değil) ya da { date, time, center, country, city, group, people: [{ name, ref, special }] }
const parseVfs = (text) => {
  const t = String(text || '');
  if (!/VFS/i.test(t) || !/Appointment Confirmation/i.test(t)) return null; // sabit İngilizce başlık (Türkçe değil)
  const date = ymd((/Appointment Date\s*([\d./-]+)/i.exec(t) || [])[1]);
  const time = hm24((/Appointment Time\s*([\d:]+\s*[ap]m)/i.exec(t) || [])[1]);
  const center = ((/Visa Application Center\s*\n?\s*([^\n]+)/i.exec(t) || [])[1] || '').trim();
  const nc = normTr(center);
  const country = COUNTRIES.find(c => nc.includes(normTr(c))) || '';
  const city = CITIES.find(c => nc.includes(normTr(c))) || '';
  const group = ((/Group URN\s*-\s*([A-Z0-9]+)/i.exec(t) || [])[1] || '').trim();
  const people = [];
  // Satır: "GULCIN GOKSELU2xxxxxx1801:00 pm" (ad + yıldızlı pasaport + saat bitişik) … ardından "FRR39175487533/1" ve "FRA1IZ2026…"
  const re = /^([A-ZÇĞİÖŞÜ][A-ZÇĞİÖŞÜ' -]*?[A-ZÇĞİÖŞÜ])\s*([A-Z][\dXx*]{6,10}?)(\d{1,2}:\d{2}\s*[ap]m)\s*$/gm;
  let m;
  while ((m = re.exec(t))) {
    const rest = t.slice(m.index + m[0].length, m.index + m[0].length + 400);
    const ref = (/([A-Z]{3}\d{6,}\/\d+)/.exec(rest) || [])[1] || '';
    const special = (/\b([A-Z]{3}\d[A-Z]{2}\d{8,})\b/.exec(rest) || [])[1] || '';
    people.push({ name: m[1].replace(/\s+/g, ' ').trim(), ref, special, time: hm24(m[3]) });
  }
  if (!date || !people.length) return { date, time, center, country, city, group, people, eksik: true };
  return { date, time, center, country, city, group, people };
};

// PDF tamponundan metin (pdf-parse; paketin ana dosyası test PDF'i aradığı için lib yolundan)
const pdfText = async (buf) => (await require('pdf-parse/lib/pdf-parse.js')(buf)).text || '';

const esc = (s) => String(s == null ? '' : s).replace(/[_*`[]/g, '\\$&'); // Telegram Markdown

// Döner: gruba yazılacak metin (Markdown)
const handleVfs = async ({ db, vfs }) => {
  const head = `📅 *VFS randevu onayı*${vfs.country ? ` — ${vfs.country}` : ''}\n🗓 ${dmy(vfs.date) || '?'}${vfs.time ? ` ${vfs.time}` : ''}${vfs.center ? `\n🏢 ${esc(vfs.center)}` : ''}`;
  if (vfs.eksik) return `${head}\n\n⚠️ Belge okunamadı (tarih ya da başvuru sahibi bulunamadı) — randevuyu elle girin.`;
  const { matchVisas } = require('./gelenmail');
  const settings = (await db.collection('app_settings').doc('main').get()).data() || {};
  const visas = (await db.collection('visa_applications').get()).docs.map(d => ({ id: d.id, ref: d.ref, ...d.data() }));
  const now = new Date().toISOString();
  const office = `VFS${vfs.city ? ` ${vfs.city}` : ''}`;
  const lines = [];
  const mailOn = settings.autoSureliMail !== false;
  // Kişi başına randevu maili durumu (gelenmail.js ile aynı kurallar): ayarda kapalı / başvuruda kapalı / e-posta yok / gider
  const mailNote = async (v) => {
    if (!mailOn) return '⏸ randevu maili kapalı (Ayarlar)';
    if (v.autoMailOff) return '⏸ bu başvuruda otomatik mail kapalı';
    let to = '';
    try { if (v.customerId != null && v.customerId !== '') { const c = await db.collection('customers').doc(String(v.customerId)).get(); to = normEmail((c.exists && c.data().email) || ''); } } catch { /* müşteri okunamadı */ }
    to = to || normEmail(v.customerEmail || '');
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to) ? `✉️ randevu maili 15 dk içinde gider: ${esc(to)}` : '⚠️ e-postası yok, randevu maili gitmez';
  };
  for (const p of vfs.people) {
    const row = { name: p.name, pnr: p.ref || vfs.group, purpose: vfs.country || '', office };
    const hits = matchVisas(row, visas);
    const time = p.time || vfs.time;
    if (hits.length !== 1) {
      lines.push(`⚠️ *${esc(titleCaseTr(p.name))}* — ${hits.length ? `${hits.length} açık başvuru eşleşti` : `açık ${vfs.country || ''} başvurusu bulunamadı`}, elle girin (ref ${esc(row.pnr)})`);
      continue;
    }
    const v = hits[0];
    const patch = { pnr: row.pnr, appointmentDate: vfs.date, appointmentTime: time, idataOffice: office, vfsRef: p.special || '', vfsMailAt: now, idataSecim: null };
    if (!v.processor) patch.processor = 'VFS';
    let durum = '';
    if (trHas(v.status, 'atama bekliyor', 'randevu bekliyor')) {
      const lbls = statusLabels(settings, 'Evrak Topluyor');
      patch.status = lbls.find(x => x !== 'Evrak Topluyor') || 'Evrak Topluyor';
      patch.updatedAt = now;
      durum = `\n   🔄 ${esc(v.status)} → ${esc(patch.status)}`;
    }
    const old = v.appointmentDate && String(v.appointmentDate).slice(0, 10) !== vfs.date ? ` (önceki: ${dmy(String(v.appointmentDate).slice(0, 10))})` : '';
    await v.ref.set(patch, { merge: true });
    Object.assign(v, patch);
    const yakin = hits.yakin ? `\n   🔎 ad birebir değil: VFS'te "${esc(titleCaseTr(p.name))}", CRM'de "${esc(titleCaseTr(v.customerName))}" — kontrol edin` : '';
    lines.push(`✅ *${esc(titleCaseTr(v.customerName))}* — randevu işlendi${old}, ref ${esc(row.pnr)}${durum}${yakin}\n   ${await mailNote(v)}`);
  }
  return `${head}\n\n${lines.join('\n')}`;
};

module.exports = { parseVfs, pdfText, handleVfs, hm24 };
