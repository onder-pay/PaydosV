// ===== 🧳 Seyahat dosyası tutarlılığı: uçuş · otel · sigorta tarihleri =====
// Her belge (bot okuyunca) başvuruya kendi tarih aralığını yazar: seyahatBelgeleri.{ucak|otel|sigorta} = { bas, bit, yer }.
// Yeni belge gelince diğerleriyle karşılaştırılır — tutmayan dosya konsoloslukta ret sebebidir:
//  • otel girişi = uçuş varışı (±1 gün), otel çıkışı = dönüş uçuşu (±1 gün)
//  • sigorta, uçuş ve otelin bütün tarihlerini kapsamalı
// Başvuruda seyahat tarihi boşsa ilk belgenin tarihleri yazılır (sırasıyla uçuş > otel > sigorta öncelikli).
const { dmy } = require('./tr');

const ymdOk = (x) => /^\d{4}-\d{2}-\d{2}$/.test(String(x || ''));
const gun = (a, b) => Math.round((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 86400000);
const ARALIK = (r) => `${dmy(r.bas)}${r.bit ? `–${dmy(r.bit)}` : ''}`;
const AD = { ucak: 'Uçuş', otel: 'Otel', sigorta: 'Sigorta' };

const kontrol = (b) => {
  const out = [];
  const { ucak, otel, sigorta } = b;
  if (ucak?.bas && otel?.bas) {
    if (Math.abs(gun(ucak.bas, otel.bas)) > 1) out.push(`⚠️ Otel girişi (${dmy(otel.bas)}) uçuş tarihiyle (${dmy(ucak.bas)}) tutmuyor`);
    if (ucak.bit && otel.bit && Math.abs(gun(ucak.bit, otel.bit)) > 1) out.push(`⚠️ Otel çıkışı (${dmy(otel.bit)}) dönüş uçuşuyla (${dmy(ucak.bit)}) tutmuyor`);
  }
  if (sigorta?.bas) {
    const bas = [ucak?.bas, otel?.bas].filter(ymdOk).sort()[0];
    const bit = [ucak?.bit, otel?.bit].filter(ymdOk).sort().pop();
    if (bas && sigorta.bas > bas) out.push(`⚠️ Sigorta ${dmy(sigorta.bas)}'de başlıyor, seyahat ${dmy(bas)}'de`);
    if (bit && sigorta.bit && sigorta.bit < bit) out.push(`⚠️ Sigorta ${dmy(sigorta.bit)}'de bitiyor, seyahat ${dmy(bit)}'e kadar`);
  }
  return out;
};

// v: başvuru verisi, ref: Firestore ref; tur: ucak|otel|sigorta; r: { bas, bit, yer }
// Döner: mesaj satırları (tutarlılık uyarıları ya da "✅ dosya tarihleri tutarlı")
const isleVeKontrol = async ({ v, ref, tur, r }) => {
  if (!r || !ymdOk(r.bas)) return [];
  const eski = (v.seyahatBelgeleri && typeof v.seyahatBelgeleri === 'object') ? v.seyahatBelgeleri : {};
  const b = { ...eski, [tur]: { bas: r.bas, bit: ymdOk(r.bit) ? r.bit : '', ...(r.yer ? { yer: r.yer } : {}) } };
  const patch = { seyahatBelgeleri: b, updatedAt: new Date().toISOString() };
  const lines = [];
  // Seyahat tarihi boşsa: uçuş > otel > sigorta
  const kaynak = ['ucak', 'otel', 'sigorta'].find(k => b[k]?.bas);
  if (!v.travelStart && kaynak === tur) { patch.travelStart = r.bas; if (ymdOk(r.bit)) patch.travelEnd = r.bit; lines.push(`📅 Seyahat tarihleri ${AD[tur].toLocaleLowerCase('tr-TR')} belgesinden yazıldı (${ARALIK(r)})`); }
  try { await ref.set(patch, { merge: true }); } catch (e) { console.warn('[dosya] yazılamadı:', e.message); }
  const uyari = kontrol(b);
  const diger = Object.keys(b).filter(k => k !== tur);
  if (uyari.length) lines.push(...uyari, '❗ Dosyadaki tarihler birbirini tutmuyor — konsoloslukta ret sebebi olabilir, kontrol edin');
  else if (diger.length) lines.push(`✅ ${[tur, ...diger].map(k => AD[k]).join(' · ')} tarihleri birbiriyle tutarlı`);
  return lines;
};

module.exports = { isleVeKontrol, kontrol };
