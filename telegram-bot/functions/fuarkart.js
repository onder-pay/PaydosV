// ===== 🎪 Fuar katılım kartı / bileti (gruba atılan PDF ya da fotoğraf) =====
// Örn. Messe Frankfurt "Ausstellerausweis / Exhibitor" kartı (Heimtextil), ziyaretçi bileti, e-ticket.
// Bot: 1) kartın sahibini bulur — açık vize başvurusu (ad sırasız; soyad şartı; birden çoksa ticari/fuar olan)
//      2) CRM başvurusuna fuar adı + tarihleri (boşsa) ve kart dosyasını (fuarKartUrl) yazar
//      3) başvurunun Vize Evrak kaydı varsa (evrakLink) kartı oraya yükler:
//         "Ticari davetiye … VEYA fuar katılım sözleşmesi/bileti" satırı boşsa ona, doluysa ayrı "Fuar katılım kartı" satırı.
//         Durum "yuklendi" (kontrol bekliyor) — onayı vizeci verir. Onaylı / dolu satırın üzerine YAZILMAZ.
// Tek aday yoksa hiçbir şey yazmaz, adayları listeler.
const { normTr, titleCaseTr, dmy } = require('./tr');

const ymdOk = (x) => /^\d{4}-\d{2}-\d{2}$/.test(String(x || ''));
const esc = (s) => String(s == null ? '' : s).replace(/[_*`[]/g, '\\$&');
const closed = (v) => /onay|red|iptal/.test(normTr(v.status));
const words = (s) => normTr(s).split(/[^a-z0-9]+/).filter(Boolean);
const lastWord = (s) => words(s).pop() || '';

// PDF metni fuar kartına benziyor mu (Almanca/İngilizce sabit ibareler — Türkçe değil; yine normTr ile katlanır)
// Uçak e-biletine takılmasın diye yalnız fuara özgü ibareler ("ticket" tek başına yetmez)
const looksLikeFuar = (text) => /ausstellerausweis|aussteller|exhibitor|besucherausweis|besucher|fachbesucher|\bvisitor\b|einmaleintritt|single entry|dauerkarte|tageskarte|day ticket|eintrittskarte|please fold your printout|messe ?frankfurt|fair ?ticket|trade ?fair/.test(normTr(text));

const PROMPT = `Bu bir fuar katilim karti / fuar bileti. SADECE gecerli JSON dondur:
{"type":"fuar","fuarAdi":"","sehir":"","ulke":"","start":"YYYY-MM-DD","end":"YYYY-MM-DD","firstName":"","lastName":"","firma":"","kartNo":"","kartTuru":"exhibitor|visitor|ticket"}
- fuarAdi: fuarin adi (kartta yazmiyorsa tarih + sehir + organizator (orn Messe Frankfurt) ile biliniyorsa yaz: 12-15 Ocak Frankfurt ev tekstili fuari = "Heimtextil"); emin degilsen bos birak
- ulke: Turkce (Almanya, Fransa, Italya...). Tarihler fuar tarihleri ("12.01. - 15.01.2027" → start 2027-01-12, end 2027-01-15)
- Isim: kelime arasinda yanlis bosluk varsa birlestir ("KARAT EKİN" → KARATEKİN). Kartta genelde SOYAD ustte/BUYUK, AD altta; Koelnmesse biletinde "AD SOYAD" tek satir (orn "ÖZSOY" / "KEMAL" → lastName ÖZSOY, firstName KEMAL). Turkce harfleri AYNEN yaz
- firma: kart sahibinin firmasi (orn "Myhome Tekstil ... Ltd. Sti."), kartNo: kartin numarasi/barkod numarasi
- kartTuru: "EXHIBITOR / Aussteller" → exhibitor; "VISITOR / Besucher / 1-day ticket / Einmaleintritt" → visitor
- Fuar karti / bileti DEGILSE {"type":"none"} dondur. Tahmin etme.`;

// Metinden (PDF) — ai(key, msgs, max) index.js'teki çağrı
const readFromText = async (ai, key, text) => {
  const t = await ai(key, [{ role: 'user', content: `KART METNI:\n${String(text).slice(0, 8000)}\n\n${PROMPT}` }], 500);
  const m = String(t || '').replace(/```json|```/g, '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { const j = JSON.parse(m[0]); return j && j.type === 'fuar' ? j : null; } catch { return null; }
};

// Vize Evrak başvuru no'su: https://vize.paydostur.com/#/yukle/<id>
const veIdOf = (link) => (String(link || '').match(/#\/yukle\/([\w-]{6,80})/) || [])[1] || '';

const SLOTLAR = ['davetiye_fuar', 'fuar_bileti_ek'];

// Vize Evrak'a yükle → { ok, text }. slots: tercih edilen evrak satırları (boşsa), yoksa yeni satır yeniAd
// degistir: satır doluysa yeni satır açmak yerine dosyayı yenile — 'hep' (aynı tür belge, yenisi eskisinin yerine: e-Devlet / şirket
// belgeleri) ya da 'bot' (yalnız önceki dosyayı bot yüklediyse: fuar bileti, müşterinin davetiyesinin üzerine yazılmasın).
// Vizecinin ONAYLADIĞI dosyanın üzerine hiçbir zaman yazılmaz.
const veYukle = async ({ vdb, veUpload, veId, buf, mime, fuarAdi, slots = SLOTLAR, yeniAd, not = 'Telegram botu: fuar katılım kartı', dosyaAd = 'fuar_karti', kaynak = 'basvuru_sahibi', degistir = 'bot' }) => {
  const ref = vdb.collection('basvurular').doc(veId);
  const snap = await ref.get();
  if (!snap.exists) return { ok: false, text: '⚠️ Vize Evrak kaydı bulunamadı (link eski olabilir) — kart yalnız CRM\'e kaydedildi' };
  const ext = /pdf/.test(mime) ? 'pdf' : 'jpg';
  const d0 = snap.data();
  const liste0 = Array.isArray(d0.evrakListesi) ? d0.evrakListesi : [];
  // Hangi satır: fuar satırı boş (ya da reddedilmiş) ise o, değilse yeni satır
  const bos = (e) => !e.dosyaUrl || e.durum === 'reddedildi';
  // Tercih sırasıyla (slots sırası) ilk boş satır
  const botunku = (e) => /^(telegram botu|firma belgelerinden)/.test(normTr(e.vizeciNotu || ''));
  const yenilenir = (e) => e.durum !== 'onaylandi' && (degistir === 'hep' || (degistir === 'bot' && botunku(e)));
  // Önceki tekrar yüklemelerde açılmış "(Telegram)" / "(firma)" ek satırları da aynı belgenin yeri sayılır
  const ekSatirlar = liste0.filter(e => e.eklenen && String(e.id).startsWith(`ek_${dosyaAd}_`));
  const adaylar = [...slots.map(id => liste0.find(e => e.id === id)).filter(Boolean), ...ekSatirlar];
  const hedef = adaylar.find(e => bos(e) && !(d0.musteriYuklemeleri?.[e.id]?.dosyaUrl)) || adaylar.find(yenilenir);
  const evrakId = hedef ? hedef.id : `ek_${dosyaAd}_${Date.now()}`;
  const url = await veUpload(`basvurular/${veId}/${evrakId}-${Date.now()}-${dosyaAd}.${ext}`, buf, mime);
  let satir = '';
  await vdb.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const d = s.data() || {};
    const liste = Array.isArray(d.evrakListesi) ? [...d.evrakListesi] : [];
    const i = liste.findIndex(e => e.id === evrakId);
    if (i >= 0) {
      liste[i] = { ...liste[i], durum: 'yuklendi', dosyaUrl: url, surum: (liste[i].surum ?? 0) + 1, vizeciNotu: liste[i].vizeciNotu || not };
      satir = liste[i].ad;
    } else {
      satir = yeniAd || `Fuar katılım kartı${fuarAdi ? ` (${fuarAdi})` : ''}`;
      liste.push({ id: evrakId, ad: satir, kaynak, durum: 'yuklendi', dosyaUrl: url, vizeciNotu: not, surum: 1, eklenen: true });
    }
    tx.update(ref, { evrakListesi: liste });
  });
  return { ok: true, text: `📤 Vize Evrak'a yüklendi: "${esc(satir)}" — kontrol bekliyor (onayı siz verin)` };
};

// json: readFromText / görsel okumadan; file: { buf, mime }
const handleFuarKart = async ({ db, vdb, json, file, crmUpload, veUpload }) => {
  const ad = `${json.firstName || ''} ${json.lastName || ''}`.replace(/\s+/g, ' ').trim();
  const fuar = String(json.fuarAdi || '').trim();
  const tarih = ymdOk(json.start) ? `${dmy(json.start)}${ymdOk(json.end) ? ` – ${dmy(json.end)}` : ''}` : '';
  const kartAd = /visitor|ticket|besucher/.test(normTr(json.kartTuru || '')) ? 'Fuar giriş bileti' : 'Fuar katılım kartı';
  const headFor = (nm) => `🎪 *${kartAd}*${fuar ? ` — ${esc(fuar)}` : ''}${tarih ? `\n🗓 ${tarih}${json.sehir ? ` · ${esc(json.sehir)}` : ''}` : ''}\n👤 ${esc(titleCaseTr(nm) || '—')}${json.firma ? `\n🏢 ${esc(json.firma)}` : ''}`;
  if (!json.lastName && !json.firstName) return `${headFor('')}\n\n⚠️ Kartta isim okunamadı — kaydedilmedi.`;

  // Kişi: açık başvurular, ad sırasız (kartta soyad önce), soyad şartı
  const visas = (await db.collection('visa_applications').get()).docs.map(d => ({ ...d.data(), _ref: d.ref }));
  const okunan = new Set(words(ad));
  const key = (s) => words(s).sort().join(' ');
  // Boşluksuz karşılaştırma da: PDF metni ismi bölebiliyor ("KARAT EKİN" = Karatekin)
  const bitisik = (x) => words(x).join('');
  let cand = visas.filter(v => !closed(v) && (key(v.customerName) === key(ad) || bitisik(v.customerName) === bitisik(ad)));
  if (!cand.length) {
    const { matchVisas } = require('./gelenmail');
    cand = matchVisas({ name: ad, pnr: '', purpose: json.ulke || '' }, visas).filter(v => okunan.has(lastWord(v.customerName)) || bitisik(ad).endsWith(lastWord(v.customerName)));
  }
  if (cand.length > 1) { const t = cand.filter(v => /ticari|fuar|is /.test(normTr(`${v.visaDuration || ''} ${v.visaType || ''} `))); if (t.length) cand = t; }
  if (cand.length > 1 && json.ulke) { const u = cand.filter(v => normTr(v.country) === normTr(json.ulke)); if (u.length) cand = u; }
  if (cand.length !== 1) {
    const { similarVisas } = require('./gelenmail');
    const list = (cand.length ? cand : similarVisas({ name: ad, pnr: '', purpose: '' }, visas)).slice(0, 4).map(x => `• ${esc(titleCaseTr(x.customerName || ''))} (${esc(x.visaDuration || x.country || 'vize')}${x.status ? `, ${esc(x.status)}` : ''})`).join('\n');
    return `${headFor(ad)}\n\n⚠️ ${cand.length ? `${cand.length} açık başvuru eşleşti, hangisi belli değil` : 'Açık vize başvurusu bulunamadı'} — kaydedilmedi. Kartı Vize Evrak'a elle yükleyin.${list ? `\n${cand.length ? 'Adaylar' : 'Benzer adlı açık başvurular'}:\n${list}` : ''}`;
  }
  const v = cand[0];
  const lines = [];

  // CRM: fuar bilgisi (boş alanlara) + kart dosyası
  const patch = { updatedAt: new Date().toISOString() };
  if (fuar && !v.fuarAdi) patch.fuarAdi = fuar;
  if (ymdOk(json.start) && !v.fuarStart) patch.fuarStart = json.start;
  if (ymdOk(json.end) && !v.fuarEnd) patch.fuarEnd = json.end;
  const farkli = [];
  if (fuar && v.fuarAdi && normTr(v.fuarAdi) !== normTr(fuar)) farkli.push(`fuar adı CRM'de "${esc(v.fuarAdi)}"`);
  if (ymdOk(json.start) && v.fuarStart && v.fuarStart !== json.start) farkli.push(`başlangıç CRM'de ${dmy(v.fuarStart)}`);
  try { patch.fuarKartUrl = await crmUpload(file.buf, file.mime, 'fuarkart'); } catch (e) { console.warn('[fuar] CRM görsel:', e.message); }
  await v._ref.set(patch, { merge: true });
  const yazilan = [patch.fuarAdi && 'fuar adı', patch.fuarStart && 'tarihler'].filter(Boolean);
  lines.push(`✅ *${esc(titleCaseTr(v.customerName))}* başvurusuna işlendi (${esc(v.visaDuration || v.country || 'vize')}${v.status ? `, ${esc(v.status)}` : ''})${yazilan.length ? ` — ${yazilan.join(' + ')} yazıldı` : ''}`);
  if (farkli.length) lines.push(`🔎 Kartla farklı: ${farkli.join(', ')} — kontrol edin (CRM'deki değiştirilmedi)`);

  // Vize Evrak
  const veId = veIdOf(v.evrakLink);
  if (!veId) lines.push('⚠️ Bu başvurunun Vize Evrak linki yok — kart Vize Evrak\'a yüklenemedi (CRM\'den link oluşturup kartı tekrar atın)');
  else if (!vdb) lines.push('⚠️ Vize Evrak bağlantısı yok — kart yalnız CRM\'e kaydedildi');
  else {
    // Bilet de katılımcı kartı da tek satıra: "Ticari davetiye VEYA fuar giriş bileti VEYA fuar katılım sözleşmesi"
    const ziyaretci = /visitor|ticket|besucher/.test(normTr(json.kartTuru || ''));
    const etiket = ziyaretci ? 'Fuar giriş bileti' : 'Fuar katılım kartı';
    try { lines.push((await veYukle({ vdb, veUpload, veId, buf: file.buf, mime: file.mime, fuarAdi: fuar, slots: SLOTLAR /* tek yükleme yeri: davetiye/bilet/katılım satırı; o doluysa eski başvurulardaki 'fuar bileti' satırı */, yeniAd: `${etiket}${fuar ? ` (${fuar})` : ''}`, not: `Telegram botu: ${etiket.toLocaleLowerCase('tr-TR')}`, dosyaAd: ziyaretci ? 'fuar_bileti' : 'fuar_karti' })).text); }
    catch (e) { console.error('[fuar] Vize Evrak:', e); lines.push(`⚠️ Vize Evrak'a yüklenemedi: ${esc(String(e.message || e).slice(0, 100))}`); }
  }
  return `${headFor(v.customerName || ad)}\n\n${lines.join('\n')}`;
};

module.exports = { looksLikeFuar, readFromText, handleFuarKart, veIdOf, veYukle, PROMPT };
