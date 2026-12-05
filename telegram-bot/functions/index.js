const functions = require('firebase-functions');
const admin = require('firebase-admin');
const fetch = require('node-fetch');
const crypto = require('crypto');
const genId = () => crypto.randomUUID();
// Türkçe karakter yardımcıları (ortak — bkz. tr.js / CLAUDE.md): "MEHMET AKKÖSE" → "Mehmet Akköse", "İSMAİL" → "İsmail"
const { applyMrz, passportSuspicious } = require('./mrz');
const { dmy, normTr, trHas, titleCaseTr, nameForSave, namePairForSave, normEmail, TR_DOTTED, TR_LETTERS } = require('./tr');
// Bottaki her console.error aynı zamanda sistem hata kaydına düşer (haftalık özet için; bkz. syslog.js). Kişisel veri içermesin diye 300 karakterle sınırlı.
const { logError, flushErrors } = require('./syslog');
const _consoleError = console.error.bind(console);
console.error = (...a) => { _consoleError(...a); try { logError('bot', a.map(x => (x && x.message) || String(x)).join(' ').slice(0, 300)); } catch { /* kayıt asıl işi bozmaz */ } };

// Schengen ülke adlarını Türkçe'ye çevir (AI'ın okuduğu dil ne olursa olsun)
// Türkçe karakter kuralı (bkz. CLAUDE.md): karşılaştırma normTr ile iki tarafta da ASCII küçük harf
const normalizeCountry = (raw) => {
  if (!raw) return '';
  const s = String(raw).replace(/[^\p{L}\s\/\-]/gu, ' ').trim();
  const sn = normTr(s);
  const map = [
    { tr: 'Almanya',      keys: ['DEUTSCHLAND', 'GERMANY', 'ALLEMAGNE'] },
    { tr: 'Fransa',       keys: ['FRANCE', 'FRANKREICH', 'FRANCIA'] },
    { tr: 'İsviçre',      keys: ['SCHWEIZ', 'SUISSE', 'SVIZZERA', 'SWITZERLAND', 'SVIZRA'] },
    { tr: 'İtalya',       keys: ['ITALIA', 'ITALY', 'ITALIE', 'ITALIEN'] },
    { tr: 'İspanya',      keys: ['ESPAÑA', 'ESPANA', 'SPAIN', 'ESPAGNE', 'SPANIEN'] },
    { tr: 'Belçika',      keys: ['BELGIQUE', 'BELGIE', 'BELGIUM', 'BELGIEN'] },
    { tr: 'Hollanda',     keys: ['NEDERLAND', 'NETHERLANDS', 'PAYS-BAS', 'PAYS BAS', 'NIEDERLANDE'] },
    { tr: 'Avusturya',    keys: ['ÖSTERREICH', 'OSTERREICH', 'AUSTRIA', 'AUTRICHE'] },
    { tr: 'Yunanistan',   keys: ['ELLAS', 'HELLAS', 'GREECE', 'GRÈCE', 'GRECE', 'GRIECHENLAND'] },
    { tr: 'Polonya',      keys: ['POLSKA', 'POLAND', 'POLOGNE', 'POLEN'] },
    { tr: 'Macaristan',   keys: ['MAGYARORSZÁG', 'MAGYARORSZAG', 'HUNGARY', 'HONGRIE', 'UNGARN'] },
    { tr: 'Çekya',        keys: ['ČESKO', 'CESKO', 'CZECH', 'TCHEQUE', 'TCHÈQUE', 'TSCHECHIEN'] },
    { tr: 'Slovakya',     keys: ['SLOVENSKO', 'SLOVAKIA', 'SLOVAQUIE', 'SLOWAKEI'] },
    { tr: 'Slovenya',     keys: ['SLOVENIJA', 'SLOVENIA', 'SLOVÉNIE', 'SLOVENIE', 'SLOWENIEN'] },
    { tr: 'Hırvatistan',  keys: ['HRVATSKA', 'CROATIA', 'CROATIE', 'KROATIEN'] },
    { tr: 'Portekiz',     keys: ['PORTUGAL'] },
    { tr: 'Norveç',       keys: ['NORGE', 'NORWAY', 'NORVÈGE', 'NORVEGE', 'NORWEGEN'] },
    { tr: 'İsveç',        keys: ['SVERIGE', 'SWEDEN', 'SUÈDE', 'SUEDE', 'SCHWEDEN'] },
    { tr: 'Finlandiya',   keys: ['SUOMI', 'FINLAND', 'FINLANDE', 'FINNLAND'] },
    { tr: 'Danimarka',    keys: ['DANMARK', 'DENMARK', 'DANEMARK', 'DÄNEMARK'] },
    { tr: 'İzlanda',      keys: ['ÍSLAND', 'ISLAND', 'ICELAND', 'ISLANDE'] },
    { tr: 'Estonya',      keys: ['EESTI', 'ESTONIA', 'ESTONIE', 'ESTLAND'] },
    { tr: 'Letonya',      keys: ['LATVIJA', 'LATVIA', 'LETTONIE', 'LETTLAND'] },
    { tr: 'Litvanya',     keys: ['LIETUVA', 'LITHUANIA', 'LITUANIE', 'LITAUEN'] },
    { tr: 'Lüksemburg',   keys: ['LUXEMBOURG', 'LUXEMBURG'] },
    { tr: 'Malta',        keys: ['MALTA'] },
    { tr: 'Bulgaristan',  keys: ['BULGARIA', 'BULGARIE', 'BULGARIEN', 'BĂLGARIJA', 'BALGARIJA'] },
    { tr: 'Romanya',      keys: ['ROMANIA', 'ROUMANIE', 'RUMÄNIEN', 'RUMANIEN'] },
    { tr: 'Liechtenstein',keys: ['LIECHTENSTEIN'] }
  ];
  for (const { tr, keys } of map) {
    if (keys.some(k => sn.includes(normTr(k)))) return tr;
  }
  // Türkçe yazılmış ülke adı ("ISPANYA", "Isvicre") → CRM'deki doğru yazım
  const trName = countryFromTypeName(s);
  if (trName) return trName;
  // Eşleşmedi - "/" varsa ilk parçayı al, başharfler küçük olsun
  const firstPart = s.split('/')[0].trim();
  if (!firstPart) return raw;
  return titleCaseTr(firstPart);
};
admin.initializeApp();

// Belge görselini Firebase Storage'a yükler, CRM'in açacağı indirme adresini döner.
// Önceden görsel base64 olarak müşteri kaydına gömülüyordu: kayıtlar şişiyor, CRM telefonda
// görselleri gösteremiyordu. Yükleme başarısız olursa eski davranış (gömme) — görsel kaybolmasın.
const toStorage = async (b64, name) => {
  try {
    const bucket = admin.storage().bucket();
    const path = `documents/telegram/${name}_${Date.now()}_${genId().slice(0, 8)}.jpg`;
    const token = genId();
    await bucket.file(path).save(Buffer.from(b64, 'base64'), {
      contentType: 'image/jpeg',
      metadata: { metadata: { firebaseStorageDownloadTokens: token } },
    });
    return `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
  } catch (e) {
    console.error('Storage yükleme hatası:', e.message);
    return `data:image/jpeg;base64,${b64}`;
  }
};

// ========== VİZEEVRAK (ikinci Firebase projesi: vize-evrak-f472b) ==========
let _vizeEvrakDb = null;
const getVizeEvrakDb = () => {
  if (_vizeEvrakDb) return _vizeEvrakDb;
  try {
    const raw = process.env.VIZE_EVRAK_SA;
    if (!raw) { console.error('[VİZEEVRAK] VIZE_EVRAK_SA secret yok'); return null; }
    const sa = JSON.parse(raw);
    const existing = admin.apps.find(a => a && a.name === 'vizeevrak');
    const app2 = existing || admin.initializeApp({ credential: admin.credential.cert(sa) }, 'vizeevrak');
    _vizeEvrakDb = app2.firestore();
    return _vizeEvrakDb;
  } catch (e) { console.error('[VİZEEVRAK] bağlantı hatası:', e.message); return null; }
};

// Herhangi bir dosyayı (PDF / görsel) CRM deposuna yükle → { url, path }
const storeFileP = async (buf, mime, name) => {
  const bucket = admin.storage().bucket();
  const ext = /pdf/.test(mime) ? 'pdf' : 'jpg';
  const path = `documents/telegram/${name}_${Date.now()}_${genId().slice(0, 8)}.${ext}`;
  const token = genId();
  await bucket.file(path).save(buf, { contentType: mime, metadata: { metadata: { firebaseStorageDownloadTokens: token } } });
  return { url: `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(path)}?alt=media&token=${token}`, path };
};
const storeFile = async (buf, mime, name) => (await storeFileP(buf, mime, name)).url;
const readCrmFile = async (path) => (await admin.storage().bucket().file(path).download())[0];
// Yeni Vize Evrak başvurusu → müşterinin firmasının kayıtlı belgeleri (oda faaliyet, vergi levhası…) eklenir (bkz. sirketbelge.js)
const firmaBelgeEkle = async (db, veId, companyName) => {
  try { return await require('./sirketbelge').firmaBelgeleriniEkle({ db, vdb: getVizeEvrakDb(), veUpload, readFile: readCrmFile, veId, companyName }); }
  catch (e) { console.warn('[firma] belge ekleme:', e.message); return []; }
};
// Vize Evrak (ayrı Firebase projesi) deposuna yükle — uygulamanın kendi yüklemeleriyle aynı yol: basvurular/<id>/<evrak>-<zaman>-<ad>
const TURLER_OK = ['oda', 'sicilsuret', 'vergi', 'imza', 'sicil'];
const veUpload = async (path, buf, mime) => {
  if (!getVizeEvrakDb()) throw new Error('vizeevrak bağlantısı yok');
  const app2 = admin.apps.find(a => a && a.name === 'vizeevrak');
  const bucket = app2.storage().bucket('vize-evrak-f472b.firebasestorage.app');
  const token = genId();
  await bucket.file(path).save(buf, { contentType: mime, metadata: { metadata: { firebaseStorageDownloadTokens: token } } });
  return `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
};

const VE_SABIT_FORMLAR = [
  { id: "kvkk", ad: "KVKK / GDPR Aydınlatma Formu" },
  { id: "imza_formu", ad: "İmza Formu (VIS Onay Sayfası)" },
  { id: "erisebilirlik", ad: "Erişilebilirlik ve Temsil Formu" },
  { id: "vekaletname", ad: "Yetkilendirme / Vekâletname" },
  { id: "kisisel_bilgiler", ad: "Kişisel Bilgiler Formu" },
];
const VE_COCUK_EK = [
  { id: "cocuk_formlar", ad: "Anne ve baba imzalı başvuru formu, ek form ve vekâlet sayfaları" },
  { id: "muvafakatname", ad: "Her iki ebeveynden noter onaylı muvafakatname" },
  { id: "ogrenci_belgesi", ad: "Barkodlu öğrenci belgesi" },
  { id: "pasaport", ad: "Pasaport aslı" },
  { id: "biyometrik_foto", ad: "2 adet biyometrik fotoğraf (3,5x4,5 cm)" },
  { id: "nufus_kayit_cocuk", ad: "Çocuğa ait tam vukuatlı nüfus kayıt örneği (tüm aile)" },
  { id: "ikametgah_cocuk", ad: "Çocuğa ait yerleşim yeri (ikametgâh) belgesi" },
  { id: "dilekce_cocuk", ad: "Vize talep dilekçesi" },
  { id: "refakatci_evrak", ad: "Sadece çocuk vize alacaksa: refakat edecek velinin pasaport + vize fotokopisi" },
  { id: "velayet_karari", ad: "Boşanmış ailelerde: velayet mahkeme kararı" },
];
const VE_TEMEL = [
  { id: "pasaport_g", ad: "Pasaport (son 10 yıl içinde alınmış, 2 boş sayfa)" },
  { id: "biyometrik_foto_g", ad: "Biyometrik fotoğraf (2 adet, son 6 ay)" },
  { id: "basvuru_formu_g", ad: "Vize başvuru formu (imzalı)" },
  { id: "seyahat_sigortasi_g", ad: "Seyahat sağlık sigortası (min. 30.000 EUR)" },
  { id: "ucak_rezervasyon_g", ad: "Gidiş-dönüş uçak rezervasyonu" },
  { id: "konaklama_g", ad: "Konaklama belgesi / otel rezervasyonu" },
];
const VE_AMAC_EK = {
  turistik: [{ id: "banka_ekstresi_g", ad: "Son 3 aylık banka hesap dökümü" }],
};
const VE_TICARI = {
  sirket_sahibi_ortagi: {
    basvuru_sahibi: [
      { id: "pasaport", ad: "Pasaport aslı + eski pasaport ve işlenmiş sayfaların fotokopisi", not: "Kadınların pasaportunda güncel soy isim zorunlu." },
      { id: "biyometrik_foto", ad: "2 adet biyometrik fotoğraf (son 6 ay, 3,5x4,5 cm, beyaz fon)" },
      { id: "davetiye_fuar", ad: "Ticari davetiye (antetli, kaşeli, imzalı) VEYA fuar giriş bileti/davetiyesi VEYA fuar katılım sözleşmesi", not: "3 seçenekten biri mutlaka olmalı. Davette firmanın HRB faaliyet belgesi de yer almalı. Fuar giriş bileti ekstra ücretlidir — kendiniz alırsanız buraya yükleyin, yoksa Paydos Tur temin eder." },
      { id: "imza_sirkuleri", ad: "İmza sirküleri fotokopisi" },
      { id: "oda_kaydi", ad: "Oda kaydı faaliyet belgesi (son 3 ay veya güncel)" },
      { id: "vergi_levhasi", ad: "Vergi levhası (güncel) fotokopisi" },
      { id: "ticaret_sicil", ad: "Ticaret sicil gazetesi (hisse payını gösteren) fotokopisi" },
      { id: "sgk_dokumu", ad: "SGK hizmet dökümü (karekodlu/barkodlu, e-Devlet)", not: "14 gün geçerli." },
      { id: "nufus_kayit", ad: "Nüfus kayıt örneği (Nüfus Aile: Evet-Evet, tam vukuatlı)" },
      { id: "nufus_kayit_kizlik", ad: "Evli kadınlarda ayrıca kızlık soyadıyla nüfus kayıt örneği" },
      { id: "ikametgah", ad: "Yerleşim yeri (ikametgâh) belgesi (e-Devlet)" },
      { id: "iletisim", ad: "Güncel adres, telefon, e-posta bilgileri" },
    ],
    acente: [
      { id: "dilekce", ad: "Vize talep dilekçesi (antetli, kaşeli, imzalı)", not: "Görev, seyahat tarihleri, amaç, vize süresi ve masraf karşılama belirtilmeli." },
      { id: "banka_ekstresi", ad: "Şirket + başvuru sahibi banka hesap dökümü (son 4 ay, yüksek bakiye, onaylı)", not: "14 gün geçerli." },
    ],
    paydos_tur: [
      { id: "seyahat_sigortasi", ad: "Schengen seyahat sağlık sigortası" },
      { id: "ucak_rezervasyon", ad: "Uçak rezervasyon çıktısı" },
      { id: "otel_rezervasyon", ad: "Otel rezervasyon çıktısı", not: "Aile katılıyorsa veya davetiye yoksa gerekli." },
    ],
  },
  sigortali_calisan: {
    basvuru_sahibi: [
      { id: "pasaport", ad: "Pasaport aslı + eski pasaport ve işlenmiş sayfaların fotokopisi", not: "Kadınların pasaportunda güncel soy isim zorunlu." },
      { id: "biyometrik_foto", ad: "2 adet biyometrik fotoğraf (son 6 ay, 3,5x4,5 cm, beyaz fon)" },
      { id: "davetiye_fuar", ad: "Ticari davetiye (antetli, kaşeli, imzalı) VEYA fuar katılım sözleşmesi/bileti", not: "Fuar giriş bileti ekstra ücretlidir — kendiniz alırsanız buraya yükleyin, yoksa Paydos Tur temin eder." },
      { id: "imza_sirkuleri", ad: "İşvereni firmanın imza sirküleri fotokopisi" },
      { id: "oda_kaydi", ad: "İşvereni firmanın oda kaydı faaliyet belgesi (son 3 ay/güncel)" },
      { id: "vergi_levhasi", ad: "İşvereni firmanın vergi levhası fotokopisi" },
      { id: "ticaret_sicil", ad: "İşvereni firmanın ticaret sicil gazetesi fotokopisi" },
      { id: "ssk_giris", ad: "SSK işe giriş bildirgesi (karekodlu/barkodlu, e-Devlet)" },
      { id: "sgk_dokumu", ad: "SGK hizmet dökümü (karekodlu/barkodlu, e-Devlet)", not: "14 gün geçerli." },
      { id: "nufus_kayit", ad: "Nüfus kayıt örneği (Nüfus Aile: Evet-Evet, tam vukuatlı)" },
      { id: "nufus_kayit_kizlik", ad: "Evli kadınlarda ayrıca kızlık soyadıyla nüfus kayıt örneği" },
      { id: "ikametgah", ad: "Yerleşim yeri (ikametgâh) belgesi (e-Devlet)" },
      { id: "iletisim", ad: "Güncel adres, telefon, e-posta bilgileri" },
    ],
    acente: [
      { id: "dilekce", ad: "Vize talep dilekçesi (antetli, kaşeli, imzalı)" },
      { id: "maas_bordrosu", ad: "Son 3 aylık maaş bordrosu (kaşeli, imzalı)", not: "Yeni işe başlandıysa maaş yazısı veya sözleşme aslı+fotokopi." },
      { id: "banka_ekstresi", ad: "Şirket (ticari) veya şahsi (turistik) banka hesap dökümü (son 4 ay)", not: "14 gün geçerli." },
    ],
    paydos_tur: [
      { id: "seyahat_sigortasi", ad: "Schengen seyahat sağlık sigortası" },
      { id: "ucak_rezervasyon", ad: "Uçak rezervasyon çıktısı" },
      { id: "otel_rezervasyon", ad: "Otel rezervasyon çıktısı", not: "Aile katılıyorsa veya davetiye yoksa gerekli." },
    ],
  },
  emekli: {
    basvuru_sahibi: [
      { id: "pasaport", ad: "Pasaport aslı + eski pasaport ve işlenmiş sayfaların fotokopisi", not: "Kadınların pasaportunda güncel soy isim zorunlu." },
      { id: "biyometrik_foto", ad: "2 adet biyometrik fotoğraf (son 6 ay, 3,5x4,5 cm, beyaz fon)" },
      { id: "davetiye_orijinal", ad: "Turistik davetiye (orijinal belge)", not: "Davet edenin telefonu dosyaya not düşülmeli, ayrıca dilekçe eklenmeli." },
      { id: "emeklilik_belgesi", ad: "Emeklilik belgesi (karekodlu/barkodlu, e-Devlet)" },
      { id: "emekli_maas", ad: "Son 4 aylık banka onaylı emekli maaş dökümü" },
      { id: "banka_ekstresi", ad: "Kişisel banka hesap dökümü (son 4 ay, yüksek bakiye, onaylı)", not: "14 gün geçerli." },
      { id: "nufus_kayit", ad: "Nüfus kayıt örneği (Nüfus Aile: Evet-Evet, tam vukuatlı)" },
      { id: "nufus_kayit_kizlik", ad: "Evli kadınlarda ayrıca kızlık soyadıyla nüfus kayıt örneği" },
      { id: "ikametgah", ad: "Yerleşim yeri (ikametgâh) belgesi (e-Devlet)" },
      { id: "iletisim", ad: "Güncel adres, telefon, e-posta bilgileri" },
    ],
    acente: [
      { id: "dilekce", ad: "Konsolosluğa hitaben imzalı dilekçe (seyahat tarihleri ve amacı belirtilmeli)" },
      { id: "banka_ekstresi2", ad: "Banka onaylı hesap dökümü (son 4 ay)", not: "14 gün geçerli." },
    ],
    paydos_tur: [
      { id: "seyahat_sigortasi", ad: "Schengen seyahat sağlık sigortası" },
      { id: "ucak_rezervasyon", ad: "Uçak rezervasyon çıktısı" },
      { id: "otel_rezervasyon", ad: "Otel rezervasyon çıktısı", not: "Davetiye yoksa gerekli." },
    ],
  },
  ev_hanimi_bekar: {
    basvuru_sahibi: [
      { id: "pasaport", ad: "Pasaport aslı + eski pasaport ve işlenmiş sayfaların fotokopisi", not: "Kadınların pasaportunda güncel soy isim zorunlu." },
      { id: "biyometrik_foto", ad: "2 adet biyometrik fotoğraf (son 6 ay, 3,5x4,5 cm, beyaz fon)" },
      { id: "davetiye_orijinal", ad: "Turistik davetiye (orijinal belge)", not: "Davet edenin telefonu dosyaya not düşülmeli." },
      { id: "banka_ekstresi_yakin", ad: "Varsa yakınına ait son 4 aylık yüksek bakiyeli banka dökümü (sponsorluk)" },
      { id: "banka_ekstresi", ad: "Kişisel banka hesap dökümü (son 4 ay, yüksek bakiye, onaylı)", not: "14 gün geçerli." },
      { id: "nufus_kayit", ad: "Nüfus kayıt örneği (Nüfus Aile: Evet-Evet, tam vukuatlı)" },
      { id: "nufus_kayit_kizlik", ad: "Evli kadınlarda ayrıca kızlık soyadıyla nüfus kayıt örneği" },
      { id: "ikametgah", ad: "Yerleşim yeri (ikametgâh) belgesi (e-Devlet)" },
      { id: "iletisim", ad: "Güncel adres, telefon, e-posta bilgileri" },
    ],
    acente: [
      { id: "dilekce", ad: "Konsolosluğa hitaben imzalı dilekçe (seyahat tarihleri ve amacı belirtilmeli)" },
      { id: "banka_ekstresi2", ad: "Banka onaylı hesap dökümü (son 4 ay)", not: "14 gün geçerli." },
    ],
    paydos_tur: [
      { id: "seyahat_sigortasi", ad: "Schengen seyahat sağlık sigortası" },
      { id: "ucak_rezervasyon", ad: "Uçak rezervasyon çıktısı" },
      { id: "otel_rezervasyon", ad: "Otel rezervasyon çıktısı", not: "Davetiye yoksa gerekli." },
    ],
  },
};
const veEvrakGruplariGetir = (amacId, tipId, resitDegil = false) => {
  if (amacId === "ticari" && VE_TICARI[tipId]) {
    const k = VE_TICARI[tipId];
    const gruplar = [
      { kaynak: "basvuru_sahibi", evraklar: k.basvuru_sahibi },
      { kaynak: "acente", evraklar: [...VE_SABIT_FORMLAR, ...k.acente] },
      { kaynak: "paydos_tur", evraklar: k.paydos_tur },
    ];
    if (resitDegil) gruplar.push({ kaynak: "cocuk_ek", evraklar: VE_COCUK_EK });
    return gruplar;
  }
  const ekAmac = VE_AMAC_EK[amacId] || [];
  return [{ kaynak: "genel", evraklar: [...VE_TEMEL, ...ekAmac] }];
};
const VE_AMACLAR = { ticari: "Ticari / İş / Fuar", turistik: "Turistik" };
const VE_TIPLER = {
  sirket_sahibi_ortagi: "Şirket Sahibi / Ortağı / Şahsi İş Yeri Sahibi",
  sigortali_calisan: "Sigortalı Çalışan",
  emekli: "Emekli",
  ev_hanimi_bekar: "Ev Hanımı / Bekar (Çalışmayan)",
};
const vizeEvrakBasvuruOlustur = async ({ amacId, tipId, adSoyad, telefon, email, tcNo, not, resitDegil, kaynak }) => {
  const vdb = getVizeEvrakDb();
  if (!vdb) throw new Error('vizeevrak baglantisi yok (secret eksik olabilir)');
  const id = genId();
  const gruplar = veEvrakGruplariGetir(amacId, tipId, !!resitDegil);
  const evrakListesi = gruplar.flatMap(grup =>
    grup.evraklar.map(e => ({ ...e, kaynak: grup.kaynak, durum: "bekliyor", dosyaUrl: null, vizeciNotu: "" }))
  );
  const { FieldValue } = require('firebase-admin/firestore');
  await vdb.collection('basvurular').doc(id).set({
    id,
    amac: { id: amacId, ad: VE_AMACLAR[amacId] || amacId },
    tip: { id: tipId, ad: VE_TIPLER[tipId] || tipId },
    parmakIzi: "bilinmiyor",
    bilgiler: { adSoyad: adSoyad || "", telefon: telefon || "", email: email || "", tcNo: tcNo || "", not: not || "", resitDegil: !!resitDegil },
    evrakListesi,
    olusturulmaTarihi: FieldValue.serverTimestamp(),
    durum: "aktif",
    kaynak: kaynak || "Telegram Bot",
  });
  return id;
};

// ========== CONFIG ==========
const getConfig = async () => {
  let db;
  try { 
    const { getFirestore } = require('firebase-admin/firestore');
    db = getFirestore('paydos'); 
    console.log('DB: paydos named database');
  } catch(e) { 
    db = admin.firestore(); 
    console.log('DB: default database, error:', e.message);
  }
  try {
    const doc = await db.collection('app_settings').doc('main').get();
    if (doc.exists) {
      const d = doc.data();
      console.log('Config loaded: TOKEN=' + (d.telegramBotToken ? 'YES' : 'NO') + ' KEY=' + (d.aiApiKey ? 'YES' : 'NO'));
      return { KEY: d.aiApiKey || '', TOKEN: d.telegramBotToken || '', db };
    }
    console.log('Config: app_settings/main NOT FOUND');
  } catch(e) {}
  return { KEY: '', TOKEN: '', db };
};

// ========== HELPERS ==========
const tg = async (token, method, body) => {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  return r.json();
};
// Markdown'lı mesaj Telegram'ca reddedilirse (biçim hatası: tek '*', '_' …) cevap kaybolmasın — düz metin olarak tekrar
const tgMd = async (T, method, body) => {
  const r = await tg(T, method, { ...body, parse_mode: 'Markdown' });
  if (r && r.ok === false && /parse|entit/i.test(String(r.description || ''))) {
    console.warn('[BOT] Markdown reddedildi, düz metin gönderiliyor:', r.description);
    return tg(T, method, { ...body, text: String(body.text || '').replace(/[*_`]/g, '') });
  }
  return r;
};

const dlPhoto = async (token, fid) => {
  const f = await tg(token, 'getFile', { file_id: fid });
  if (!f.ok) return null;
  const r = await fetch(`https://api.telegram.org/file/bot${token}/${f.result.file_path}`);
  return (await r.buffer()).toString('base64');
};

const toAscii = s => s ? s.replace(/ğ/g,'g').replace(/Ğ/g,'G').replace(/ü/g,'u').replace(/Ü/g,'U').replace(/ş/g,'s').replace(/Ş/g,'S').replace(/ı/g,'i').replace(/İ/g,'I').replace(/ö/g,'o').replace(/Ö/g,'O').replace(/ç/g,'c').replace(/Ç/g,'C') : '';

// MRZ formatından gerçek isme dön (UE→Ü, OE→Ö, AE→Ä, SS→ß)
// AI bazen MRZ'den "GUEL" gibi okur, asıl isim "GÜL" - bunu düzeltir
const fromMrz = (s) => {
  if (!s) return '';
  return s
    .replace(/UE/g, 'Ü').replace(/Ue/g, 'Ü').replace(/ue/g, 'ü')
    .replace(/OE/g, 'Ö').replace(/Oe/g, 'Ö').replace(/oe/g, 'ö')
    .replace(/AE/g, 'Ä').replace(/Ae/g, 'Ä').replace(/ae/g, 'ä')
    .replace(/SS/g, 'ß');
};

// MRZ ülke kodu sızması temizleyici
// MRZ formatı: P<TUR<SOYAD<<AD  →  bot bazen "TUR" ülke kodunu soyada ekler
// Örnek: gerçek soyad "OKCU" iken bot "TUROKCU" okur.
// Sızıntı MRZ'den gelir → ASCII'dir. Soyadda Türkçe harf varsa (TÜRKKAN, TÜRKOĞLU)
// görsel alandan okunmuştur, sızıntı OLAMAZ. Türk/Tur ile başlayan gerçek soyadlar
// (TURKMEN, TURGUTLU, TURANLI …) da korunur — yanlış kesmek, kesmemekten çok daha kötü.
const TUR_REAL_PREFIX = /^tur(k|gut|han|an|gay|al|na)/;
const stripCountryCode = (lastName, nationality) => {
  if (!lastName) return lastName;
  const isTr = !nationality || /tur|\btr\b|turkiye|turkey/.test(normTr(nationality)); // /türkiye/i "TÜRKİYE"yi tanımaz
  if (!isTr) return lastName;
  const ln = lastName.trim();
  if (TR_LETTERS.test(ln)) return ln;
  const first = ln.split(/\s+/)[0];
  const m = first.match(/^TUR([A-Z]+)$/i);
  if (m && m[1].length >= 4 && !TUR_REAL_PREFIX.test(normTr(first))) {
    const out = ln.replace(/^TUR/i, '');
    console.log(`[BOT] TUR ulke kodu temizlendi: "${ln}" -> "${out}"`);
    return out;
  }
  return ln;
};

// Pasaporttaki yazılardan gelen geçersiz isim/soyad kelimelerini temizle
// Örn: "İMZA ATAMAZ", "UNABLE TO SIGN" (çocuk pasaportlarında imza alanı),
// "HOLDER SIGNATURE", "HAMILININ IMZASI" vb.
const INVALID_NAME_WORDS = [
  'ATAMAZ', 'IMZA', 'İMZA', 'IMZASI', 'İMZASI', 'UNABLE', 'SIGN', 'SIGNATURE',
  'HOLDER', 'HAMILININ', 'HAMILIN', 'REPUBLIC', 'TURKEY', 'CUMHURIYETI',
  'PASAPORT', 'PASSPORT', 'SURNAME', 'SOYADI', 'NAME', 'ADI', 'TYPE', 'TÜRÜ'
];
const cleanInvalidName = (name) => {
  if (!name) return name;
  const words = name.trim().split(/\s+/);
  const filtered = words.filter(w => {
    const u = toAscii(w).toUpperCase();
    return !INVALID_NAME_WORDS.some(bad => toAscii(bad).toUpperCase() === u);
  });
  const result = filtered.join(' ').trim();
  if (result !== name.trim()) {
    console.log(`[BOT] Gecersiz kelime temizlendi: "${name}" -> "${result}"`);
  }
  return result;
};

// İki ismin MRZ-uyumlu eşleşmesini kontrol et
// "GUEL" araması hem "GÜL" hem "GUL" ile eşleşmeli
const fuzzyNameMatch = (botName, customerName) => {
  if (!botName || !customerName) return false;
  // Tam ascii eşleşme (Türkçe karakterleri normalize ederek)
  const botAscii = toAscii(botName).toUpperCase();
  const custAscii = toAscii(customerName).toUpperCase();
  if (botAscii === custAscii) return true;
  // MRZ formatından gerçek isme çevir, sonra ascii karşılaştır
  const botFromMrz = toAscii(fromMrz(botName)).toUpperCase();
  if (botFromMrz === custAscii) return true;
  // Bazı kelimeler MRZ artığı diğerleri değil — kelime kelime karşılaştır
  const botWords = botAscii.split(/\s+/).filter(Boolean).sort();
  const custWords = custAscii.split(/\s+/).filter(Boolean).sort();
  if (botWords.length !== custWords.length) return false;
  return botWords.every((bw, i) => {
    const cw = custWords[i];
    if (bw === cw) return true;
    // GUEL → GUL (UE → U fallback)
    const bwSimple = bw.replace(/UE/g,'U').replace(/OE/g,'O').replace(/AE/g,'A');
    return bwSimple === cw;
  });
};

const namesMatch = (a, b) => {
  if (!a || !b) return false;
  return fuzzyNameMatch(a, b);
};

const FOREIGN_PT = 'Yabancı Pasaport'; // CRM FOREIGN_PASSPORT ile birebir
const isForeignNat = (n) => !!String(n || '').trim() && !/^(tur|tr$|t\.?c\.?(\s|$))/.test(normTr(n)); // TUR, TÜRKİYE, Turkish, T.C., Türkiye Cumhuriyeti → yerli
const detectPT = (no, foreign) => {
  if (foreign) return FOREIGN_PT; // yabancı pasaport no'su S/D/G ile başlasa da Türk pasaportu türü değildir
  if (!no) return 'Bordo Pasaport (Umuma Mahsus)';
  const f = no.trim()[0]?.toUpperCase();
  if (f === 'S') return 'Yeşil Pasaport (Hususi)'; // CRM passportTypes ile birebir (eskiden 'Yesil' yazılıyordu)
  if (f === 'G' || f === 'Z') return 'Gri Pasaport (Hizmet)'; // CRM detectPassportType 'Z' kullanır
  if (f === 'D') return 'Siyah Pasaport (Diplomatik)';
  return 'Bordo Pasaport (Umuma Mahsus)';
};

// ========== TARİH KONTROL ==========

const validateDates = (json, dtype) => {
  // Tüm tarih kısıtlamaları kaldırıldı — her belge kaydedilir
  return [];
};

// ========== AI ==========
let lastAiError = '';
const ai = async (key, msgs, max = 1000) => {
  lastAiError = '';
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: max, messages: msgs })
    });
    if (!r.ok) {
      const err = await r.text();
      console.error('AI API error:', r.status, err.slice(0, 200));
      let reason = 'API ' + r.status;
      try { const j = JSON.parse(err); if (j.error && j.error.message) reason += ': ' + j.error.message; } catch (e) {}
      if (r.status === 400 && /credit|balance/i.test(err)) reason = 'API kredisi bitmiş (400) — Anthropic bakiyesi yükleyin';
      else if (r.status === 401) reason = 'API anahtarı geçersiz (401) — anahtarı kontrol edin';
      else if (r.status === 404) reason = 'Model bulunamadı (404) — model adı güncel değil';
      else if (r.status === 429) reason = 'Rate limit (429) — biraz bekleyip tekrar deneyin';
      lastAiError = reason;
      return null;
    }
    const data = await r.json();
    const text = data.content?.[0]?.text || '';
    console.log('AI response:', text.slice(0, 100));
    return text;
  } catch(e) { console.error('AI fetch error:', e.message); lastAiError = 'Bağlantı hatası: ' + e.message; return null; }
};

const detectType = async (key, b64) => {
  // Detect adımını atla — direkt okumayı dene, JSON'dan tür anla
  const t = await ai(key, [{ role: 'user', content: [
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } },
    { type: 'text', text: `Sen bir seyahat acentesi CRM asistanisin. Bu gorselden bilgileri JSON olarak cikar. Sadece JSON yaz, baska hicbir sey yazma.

==================== EN ONEMLI KURAL ====================
MRZ SATIRINI KULLANMA. ASLA.
MRZ satiri = altta sik sik "<" karakteri geçen satirlar:
  P<TURCOBAN<<GUEL<<<<<<<<<<<<<<<<<<<<<<<<
  CD<<COBAN<<GUEL<<<<<<<<<<<<<<<<<<<<<<<<
  732310639TUR8801096F...
Bu satirlardan isim, soyad, pasaport no, tarih VS HICBIR SEY okuma.

GERCEK ISIMI BURDAN OKU:
- Schengen vize sticker'inda ORTADA, fotografin yaninda "SOYAD, AD" yazar (ornek: "COBAN, GÜL")
- Pasaportta ust kisimda "SOYADI / SURNAME" ve "ADI / NAME" satirlari vardir. SADECE BU IKI ALANI OKU.
- Bu alanlarda Turkçe karakter (Ü, Ö, Ç, Ş, Ğ, İ) AYNEN GORUNUR
- MRZ'de "GUEL" yazsa bile, gercekte gozle "GÜL" yazıyorsa, "GÜL" yaz
- MRZ'de "OEZ" yazsa bile, gercekte gozle "ÖZ" yazıyorsa, "ÖZ" yaz
- Eger gozle goremiyorsan bos birak, MRZ'ye düşme

!!! PASAPORT ICIN KRITIK UYARI !!!
- MRZ satiri "P<TUROKCU<<GOKCE" gibi gorunur. Burada "TUR" ULKE KODUDUR, soyadin parcasi DEGILDIR.
- Soyad "OKCU" dur, "TUROKCU" DEGIL. Asla ulke kodunu (TUR) soyada ekleme.
- Pasaport numarasi SAG USTTE "PASAPORT NO. / PASSPORT NO." yaninda yazar (ornek: U26243131). MRZ'deki numarayi DEGIL, bu ust sagdaki numarayi al.
- SOYADI alanini "SOYADI / SURNAME" yazisinin ALTINDAN, ADI alanini "ADI / NAME" yazisinin ALTINDAN oku.
- !!! IKI ON AD DURUMU !!! "ADI / NAME" alaninda BIRDEN FAZLA kelime olabilir (ornek: "SEDA GUCLU"). Bu kisinin IKI ON ADI demektir. HEPSI firstName'dir. Ornek: SOYADI=AGAC, ADI=SEDA GUCLU -> lastName="AĞAÇ", firstName="SEDA GÜÇLÜ". ADI alanindaki ikinci kelimeyi ASLA soyad yapma. Soyad SADECE "SOYADI / SURNAME" satirindaki kelimedir.
- Ozet: lastName HER ZAMAN "SOYADI / SURNAME" satirindan, firstName HER ZAMAN "ADI / NAME" satirindan (kac kelime olursa olsun hepsi) alinir.
- "IMZA ATAMAZ", "UNABLE TO SIGN", "HAMILININ IMZASI", "HOLDER'S SIGNATURE" yazilari IMZA ALANIDIR. Bunlar isim/soyad DEGILDIR, OKUMA. Cocuk pasaportlarinda imza yerine bu yazar.
- Eger SOYADI alanini net goremiyorsan bos birak, baska bir yazidan (imza, MRZ) ALMA.

Schengen vizede isim virgulle ayrilir: "COBAN, GÜL" -> lastName="COBAN", firstName="GÜL"
==========================================================

JSON formatlar:

Pasaport:
{"type":"passport","firstName":"","lastName":"","birthDate":"YYYY-MM-DD","birthPlace":"","nationality":"","passportNo":"","issueDate":"YYYY-MM-DD","expiryDate":"YYYY-MM-DD","gender":"","tcKimlik":"","mrz1":"","mrz2":""}
- mrz1 / mrz2: pasaportun EN ALTINDAKI iki MRZ satirini HARFI HARFINE, "<" isaretleriyle birlikte kopyala (mrz1 "P<" ile baslar). SADECE bu iki alana yaz;
  diger alanlari yine yukaridaki GORSEL alanlardan oku (MRZ yasagi surer). Sistem kontrol basamaklarini kendisi dogrular.
- YABANCI PASAPORT (MRZ "P<TUR" ile BASLAMIYORSA, orn P<BEL, P<D<<, P<NLD): etiketler baska dildedir — soyad "Naam / Nom / Name / Surname", ad "Voornamen / Prenoms / Vornamen / Given names".
  nationality = ulke kodu (BEL, DEU, NLD...). tcKimlik bos. passportNo oldugu gibi (2 harfle baslayabilir, orn ES135601).
  ALMAN PASAPORTU: "1. [a] Name / Surname / Nom" = SOYAD (orn KARACA). "[b] Geburtsname / Name at birth / Nom de naissance" (orn TUTAR) DOGUM/KIZLIK SOYADIDIR — lastName'e EKLEME, tamamen atla.
  Ulke kodu "D" = Almanya. Pasaport no harf+rakam karisik 9 karakterdir (orn C4WTYZH4V).
- expiryDate: "GECERLILIK TARIHI / DATE OF EXPIRY" alaninda YAZAN tarih. Verilis tarihine 10 yil ekleyerek TAHMIN ETME.

iDATA teslim fisi (kagit fis; ustte "Pasaportunuz bu fis ile teslim edilecektir", "BAŞVURU TAKİP NO", sag ustte iDATA logosu — PASAPORT DEGILDIR, uzerinde pasaport no yazsa bile type "idatafis"):
!!! Pasaport KAPAGINA yapistirilmis kucuk iDATA ETIKETI (barkod + S4097636 + ad + pasaport no) FIS DEGILDIR. Gorselde konsolosluk mektubu varsa (numarali kutular 1-16, "Visum", "Visumantrag", "abgelehnt", "ABLEHNUNGSBESCHEID", "Gründe", "Anmerkungen", "refus", "rifiuto") — ustunde etiketli pasaport olsa bile — type "ret" yaz, takipNo/ad/pasaport no etiketten.
{"type":"idatafis","takipNo":"","firstName":"","lastName":"","passportNo":"","basvuruTarihi":"YYYY-MM-DD","seyahatTarihi":"YYYY-MM-DD","birthDate":"YYYY-MM-DD"}
- takipNo: "BAŞVURU TAKİP NO" yanindaki kod AYNEN (orn S4092386 — bastaki harf dahil)
- lastName: "SOYADI", firstName: "ADI", passportNo: "PASAPORT NO"; tarihler GG/AA/YYYY (ONCE GUN sonra AY: 01/12/2026 = 1 Aralik 2026 -> 2026-12-01) -> YYYY-MM-DD (basvuruTarihi: "BAŞVURU TARİHİ", seyahatTarihi: "SEYAHAT TARİHİ", birthDate: "DOĞUM TARİHİ")
- Ucret satirlarini (KOORDINASYON, KONSOLOSLUK BEDELI, SMS) YAZMA

Ucus rezervasyonu / e-bilet ekran goruntusu (PNR / booking ref, kalkis-varis, havayolu, yolcu adlari):
{"type":"ucak","pnr":"","yolcular":[""],"gidis":"YYYY-MM-DD","donus":"YYYY-MM-DD","rota":"","varisSehri":"","ulke":""}
- yolcular AD SOYAD (Mr/Mrs atla). donus: donus ucusunun tarihi (tek yon ise bos). ulke Turkce.

Otel rezervasyonu ekran goruntusu (Booking, Hotels.com, otel teyidi: otel adi, giris-cikis, misafir):
{"type":"otel","otel":"","sehir":"","ulke":"","giris":"YYYY-MM-DD","cikis":"YYYY-MM-DD","misafirler":[""],"cocukSayisi":0,"rezNo":"","iptalSon":"YYYY-MM-DD"}
- misafirler: tire ile birlesik adlari ayir ("RAŞİT-AYNUR ŞAMA" → "RAŞİT ŞAMA","AYNUR ŞAMA"). cocukSayisi: adi yazilmayan cocuk sayisi. iptalSon: ucretsiz iptal son gun.

Turk sirket belgesi (Oda faaliyet belgesi, Oda sicil kayit sureti, Vergi levhasi, Imza sirkuleri, Ticaret sicil gazetesi — KISI degil FIRMA belgesi):
{"type":"sirket","belge":"oda|sicilsuret|vergi|imza|sicil","unvan":"","tarih":"YYYY-MM-DD","vkn":"","odaSicilNo":"","sonYil":0}
- odaSicilNo: "Oda Sicil No" (orn 34997), Ticaret Sicil No DEGIL
- sonYil: YALNIZ vergi levhasinda — "YIL / BEYAN OLUNAN MATRAH" tablosundaki EN BUYUK yil (orn 2025)
- belge: oda = Oda faaliyet belgesi; sicilsuret = Ticaret/Sanayi Odasi SICIL KAYIT SURETI; vergi; imza (imza sirkuleri); sicil (ticaret sicil gazetesi)
- unvan: firmanin TAM ticaret unvani Turkce harflerle aynen. tarih: belgenin duzenlenme tarihi.

Fuar katilim karti / fuar bileti (Ausstellerausweis / Exhibitor / Besucher / Visitor / e-ticket; fuar adi, tarihleri, kisi ve firma adi yazar — pasaport/vize DEGILDIR):
{"type":"fuar","fuarAdi":"","sehir":"","ulke":"","start":"YYYY-MM-DD","end":"YYYY-MM-DD","firstName":"","lastName":"","firma":"","kartNo":"","kartTuru":"exhibitor|visitor|ticket"}
- Kartta genelde SOYAD ustte, AD altta ("ÖZSOY" / "KEMAL" → lastName ÖZSOY, firstName KEMAL). ulke Turkce (Almanya...). Tarihler fuar tarihleri.

Vize RET karari (konsolosluk mektubu: "ABLEHNUNGSBESCHEID" / "Refus de visa" / "Rifiuto del visto" / "Refusal of visa" / "Denegación de visado" — ustunde iDATA etiketli pasaport olabilir; pasaport fotografi DEGILDIR, type "ret"):
{"type":"ret","country":"","firstName":"","lastName":"","passportNo":"","takipNo":"","decisionDate":"YYYY-MM-DD","reasons":[""]}
- country: reddeden ulke Turkce (Almanca mektup / "Auslandsvertretung" → "Almanya"; Fransizca → "Fransa"; Italyanca → "İtalya")
- iDATA etiketi varsa: takipNo = etiketteki kod (orn S4098668 — S + 7 RAKAM; "/" ya da harf okursan rakami tekrar bak), ad soyad ve pasaport no etiketten (GULGUN TUGAL, U25249242). Etikette isim "AD SOYAD" sirasindadir: "RAMAZAN TATLISU" → firstName RAMAZAN, lastName TATLISU. Yoksa hitap satirindaki soyad ("Frau TUGAL" → lastName "TUGAL")
- reasons: YALNIZ ISARETLI (X / ✓) kutularin gerekcesi, Turkce kisa (orn "Seyahat amacı ve koşulları kanıtlanmadı", "Yeterli maddi imkan kanıtlanmadı", "Geri dönüş niyeti şüpheli", "Sahte/değiştirilmiş belge"). Isaret gorunmuyorsa bos dizi — TAHMIN ETME
- decisionDate: mektubun tarihi gorunuyorsa

Schengen vize:
{"type":"schengen","firstName":"","lastName":"","passportNo":"","country":"","visaNumber":"","entryType":"","startDate":"YYYY-MM-DD","endDate":"YYYY-MM-DD","stayDuration":""}

ABD vize:
{"type":"usa","firstName":"","lastName":"","passportNo":"","issueDate":"YYYY-MM-DD","endDate":"YYYY-MM-DD"}

Oturma izni karti (Residence Permit / Aufenthaltstitel / Titre de sejour / Permesso di soggiorno / Άδεια Διαμονής / Verblijfsvergunning — bir ULKENIN verdigi oturma izni kartidir, pasaport ve vize DEGILDIR):
{"type":"residence","firstName":"","lastName":"","birthDate":"YYYY-MM-DD","nationality":"","country":"","permitNo":"","category":"","issueDate":"YYYY-MM-DD","expiryDate":"YYYY-MM-DD"}
- country: karti VEREN ulke (ust baslik / ulke kodu: GRC=Yunanistan, D=Almanya, F=Fransa, I=Italya, NL=Hollanda...). Uyruk (nationality, orn TUR) ile KARISTIRMA
- permitNo: kartin numarasi (orn E15476634 — genelde sag ustte)
- category: izin turu Turkce kisa (orn "FAMILY MEMBER" -> "Aile üyesi", "WORK" -> "Çalışma", "STUDENT" -> "Öğrenci", "LONG-TERM RESIDENT" -> "Uzun süreli ikamet")
- expiryDate: "CARD EXPIRY" / "GÜLTIG BIS" / "VALID UNTIL" (GG MM YYYY -> YYYY-MM-DD). issueDate yoksa bos birak
- ISIM: "SURNAME Name" / "EPONYMO Onoma" alaninda BUYUK HARFLE yazilan kisim SOYADIDIR, kucuk harfli (Ilk harfi buyuk) kisim ADDIR.
  Ornek "NERIMAN Huseyin Olcay" -> lastName="NERIMAN", firstName="Huseyin Olcay". Ayri satirlarda "Surname / Given names" varsa ona gore al.

T.C. Kimlik Karti (ustte "TÜRKİYE CUMHURİYETİ KİMLİK KARTI / REPUBLIC OF TURKEY IDENTITY CARD" yazar, pasaport DEGILDIR):
{"type":"idcard","firstName":"","lastName":"","tcKimlik":"","birthDate":"YYYY-MM-DD"}
- tcKimlik: sol ustte "T.C. Kimlik No / TR Identity No" altindaki 11 hane
- lastName: "Soyadı / Surname" altindan, firstName: "Adı / Given Name(s)" altindan (birden fazla kelimeyse hepsi firstName). Turkce harfleri aynen yaz (ÖZGÜR, DURANLIOĞLU)
- birthDate: "Doğum Tarihi / Date of Birth" (GG.AA.YYYY -> YYYY-MM-DD)
- Kartin arka yuzu (MRZ'li, "IDTUR" ile baslar) gelirse isim/no icin yine MRZ KULLANMA; on yuzde gorunmeyen alani bos birak

==================== SCHENGEN VIZE ALANLARI ====================
- VIZE NUMARASI (visaNumber): Sag ust kosede VEYA dikey olarak solda kirmizi, 9 hane, "0" ile baslar (orn: 073232513).
  !!! DOGRULAMA: MRZ alt satirinin BASINDAKI ilk 9 rakam = vize numarasidir (orn MRZ "0732325130TUR..." -> vize no "073232513"). Gorselden okudugun numarayi bu 9 rakamla KARSILASTIR; farkliysa MRZ'deki 9 rakami kullan. (SADECE vize NUMARASI icin MRZ rakamlarina bakabilirsin; ISIM/SOYAD icin MRZ'ye ASLA bakma.)
- PASAPORT NO (passportNo): Sticker uzerinde "PASSPORT NO" / "Nr. de passeport" yaninda, harf+7-8 rakam (orn: U22793292)
  -> visaNumber ile KARISTIRMA, FARKLI alanlardir
- ULKE (country): Ust basligindaki ülke (orn: "DEUTSCHLAND/GERMANY/ALLEMAGNE")
- !!! TARIHLER (startDate / endDate) — EN COK HATA BURADA, DIKKAT !!!
  "SCHENGEN-STAATEN" / "ETATS SCHENGEN" yazisinin ALTINDA YAN YANA IKI TARIH vardir.
  SOLDAKI = startDate (baslangic), SAGDAKI = endDate (bitis). Ornek: "25-06-26   24-06-27" -> startDate=2026-06-25, endDate=2027-06-24.
  Bu iki tarihin arasinda/altinda genelde vize tipi (C/D), pasaport no ve "MULT" bulunur.
  !!! DOGUM TARIHINI ASLA startDate YAPMA. Vizede tek basina duran, dusuk yilli (orn 2003, 2008, 1989) bir tarih DOGUM tarihidir; vize tarihi DEGILDIR, onu KULLANMA.
  !!! startDate HER ZAMAN endDate'ten ONCEdir; ikisi genelde ayni yil veya 1 yil farklidir. Tek basina duran "duzenleme tarihi" (orn 04-06-26) de startDate DEGILDIR.
- KALIS SURESI (stayDuration): "DURATION OF STAY" / "DAUER" / "AUFENTHALT" yaninda sayi (orn: 90)
- GIRIS TIPI (entryType): "NUMBER OF ENTRIES" / "ANZAHL DER EINREISEN" yaninda (MULT / 1 / 2)
- !!! ISIM — SEHIR ADINI ISIM SANMA !!!
  Vizede fotografin yaninda "IZMIR", "ANKARA", "ISTANBUL", "BERLIN" gibi bir SEHIR adi gorebilirsin. Bu, vizeyi DUZENLEYEN yer/konsoloslektur (Ausstellungsort), ISIM DEGILDIR.
  Gercek isim HER ZAMAN "SOYAD, AD" formatinda VIRGULLUDUR (orn: "BAGCI, BÜSRA" -> lastName=BAĞCI, firstName=BÜŞRA). Virgullu isim satirini bul; virgulsuz tek kelime sehir adini ISIM olarak ALMA.

==================== TARIH FORMATI ====================
GG-AA-YY veya GG.AA.YY (orn: 22-06-26):
- YY 00-30 -> 20YY (26 -> 2026)
- YY 31-99 -> 19YY (95 -> 1995)
GG-AA-YYYY -> direkt kullan

==================== SANITY ====================
1. startDate ve endDate AYNI GUN OLAMAZ
2. Tarihler 2020 oncesi veya 2035 sonrasi sapkin demektir, tekrar bak
3. visaNumber ile passportNo aynı OLAMAZ
4. ISIM ALANLARINI MRZ'DEN OKUMA — gercekte gozle goremiyorsan bos birak
5. firstName veya lastName bir SEHIR adi (IZMIR, ANKARA, ISTANBUL, BERLIN...) ISE YANLISTIR — virgullu "SOYAD, AD" satirini tekrar bul
6. startDate, endDate'ten ONCE olmali. Degilse tarihleri karistirmissin, tekrar bak
7. startDate bir DOGUM tarihi gibi cok eski (orn 1989, 2003) ise YANLISTIR — vize baslangici "SCHENGEN-STAATEN" altindaki SOLDAKI tarihtir` }
  ]}], 700);
  if (!t) return { dtype: null, json: null };
  const m = t.replace(/```json|```/g, '').trim().match(/\{.*\}/s);
  if (!m) return { dtype: null, json: null };
  try {
    const json = JSON.parse(m[0]);
    const dtype = json.type === 'ucak' ? 'ucak' : json.type === 'otel' ? 'otel' : json.type === 'sirket' ? 'sirket' : json.type === 'fuar' ? 'fuar' : json.type === 'ret' ? 'ret' : json.type === 'idatafis' ? 'idatafis' : json.type === 'residence' ? 'residence' : json.type === 'idcard' ? 'idcard' : json.type === 'passport' ? 'passport' : json.type === 'schengen' ? 'schengen' : json.type === 'usa' ? 'usa' : (json.passportNo ? 'passport' : json.visaNumber ? 'schengen' : json.endDate ? 'usa' : null);
    // MRZ doğrulaması: bitiş tarihi (kontrol basamağı tutuyorsa) ve yabancı pasaportta ad/soyad/uyruk/numara
    if (dtype === 'passport') { const fx = applyMrz(json); if (fx.length) console.log('MRZ düzeltme:', fx.join(' | ')); } else { delete json.mrz1; delete json.mrz2; }
    console.log('Detected:', dtype, 'Name:', json.firstName, json.lastName);
    return { dtype, json };
  } catch(e) { console.error('JSON parse error:', e.message); return { dtype: null, json: null }; }
};


// Otomatik pasaport kırpma
const autoCrop = async (key, b64) => {
  const t = await ai(key, [{ role: 'user', content: [
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } },
    { type: 'text', text: 'Pasaport sayfasinin sinirlarini % ver. JSON: {"x":0,"y":0,"w":100,"h":100}' }
  ]}], 200);
  if (!t) return null;
  const m = t.replace(/```json|```/g, '').trim().match(/\{.*\}/s);
  if (!m) return null;
  try { const c = JSON.parse(m[0]); return (c.w > 30 && c.h > 30) ? c : null; } catch { return null; }
};

// Görseli Firestore'a yazmadan önce küçült — büyük base64 bellek taşmasına (OOM) yol açıyor
const shrinkImg = async (b64) => {
  try {
    const sharp = require('sharp');
    const buf = Buffer.from(b64, 'base64');
    const out = await sharp(buf)
      .rotate()
      .resize({ width: 1100, height: 1100, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 70, mozjpeg: true })
      .toBuffer();
    const küçük = out.toString('base64');
    console.log(`[BOT] görsel küçültüldü: ${Math.round(b64.length/1024)}KB → ${Math.round(küçük.length/1024)}KB`);
    return küçük;
  } catch (e) { console.error('[BOT] görsel küçültülemedi:', e.message); return b64; }
};

const cropImg = async (b64, crop) => {
  try {
    const sharp = require('sharp');
    const buf = Buffer.from(b64, 'base64');
    const meta = await sharp(buf).metadata();
    const left = Math.max(0, Math.round(meta.width * crop.x / 100));
    const top = Math.max(0, Math.round(meta.height * crop.y / 100));
    const width = Math.min(meta.width - left, Math.round(meta.width * crop.w / 100));
    const height = Math.min(meta.height - top, Math.round(meta.height * crop.h / 100));
    if (width < 100 || height < 100) return b64;
    return (await sharp(buf).extract({ left, top, width, height })
      .resize({ width: 1200, height: Math.round(1200 * 88 / 125), fit: 'inside' })
      .jpeg({ quality: 75 }).toBuffer()).toString('base64');
  } catch { return b64; }
};

// ========== FIRESTORE SAVE ==========

// Pasaport bitişine 1 yıldan az kaldıysa / dolmuşsa uyarı metni
const passportExpiryWarn = (expiryDate) => {
  if (!expiryDate || !/^\d{4}-\d{2}-\d{2}$/.test(expiryDate)) return '';
  const exp = new Date(expiryDate + 'T00:00:00');
  if (isNaN(exp.getTime())) return '';
  const now = new Date(); now.setHours(0,0,0,0);
  const sixMonths = new Date(now.getFullYear(), now.getMonth() + 6, now.getDate());
  const oneYear = new Date(now.getFullYear() + 1, now.getMonth(), now.getDate());
  const days = Math.ceil((exp - now) / 86400000);
  if (exp < now) return `\n\n🔴 *DİKKAT: PASAPORT SÜRESİ DOLMUŞ!*\n📅 ${dmy(expiryDate)}`;
  if (exp <= sixMonths) return `\n\n🔴 *UYARI: Pasaport bitişine 6 aydan az kaldı!*\n📅 ${dmy(expiryDate)} (${days} gün) — Schengen için yetersiz, yenilenmeli.`;
  if (exp <= oneYear) return `\n\n⚠️ *UYARI: Pasaport bitişine 1 yıldan az kaldı!*\n📅 ${dmy(expiryDate)} (${days} gün) — Vize başvurusu öncesi yenilenmesi önerilir.`;
  return '';
};

// Doğum yeri: pasaporttaki "DENIZLI" gibi büyük harfli ASCII yazımı 81 il listesiyle eşleştirip doğru yazar
// (CRM'deki placeTr ile aynı mantık). İl değilse (ilçe/yurt dışı) Türkçe başlık biçimine çevrilir.
const TR_ILLER = ['Adana','Adıyaman','Afyonkarahisar','Ağrı','Amasya','Ankara','Antalya','Artvin','Aydın','Balıkesir','Bilecik','Bingöl','Bitlis','Bolu','Burdur','Bursa','Çanakkale','Çankırı','Çorum','Denizli','Diyarbakır','Edirne','Elazığ','Erzincan','Erzurum','Eskişehir','Gaziantep','Giresun','Gümüşhane','Hakkari','Hatay','Isparta','Mersin','İstanbul','İzmir','Kars','Kastamonu','Kayseri','Kırklareli','Kırşehir','Kocaeli','Konya','Kütahya','Malatya','Manisa','Kahramanmaraş','Mardin','Muğla','Muş','Nevşehir','Niğde','Ordu','Rize','Sakarya','Samsun','Siirt','Sinop','Sivas','Tekirdağ','Tokat','Trabzon','Tunceli','Şanlıurfa','Uşak','Van','Yozgat','Zonguldak','Aksaray','Bayburt','Karaman','Kırıkkale','Batman','Şırnak','Bartın','Ardahan','Iğdır','Yalova','Karabük','Kilis','Osmaniye','Düzce'];
const PLACE_ALIAS = { afyon: 'Afyonkarahisar', maras: 'Kahramanmaraş', 'k.maras': 'Kahramanmaraş', urfa: 'Şanlıurfa', antep: 'Gaziantep', icel: 'Mersin', izmit: 'Kocaeli', adapazari: 'Sakarya', antakya: 'Hatay' };
// OCR bazen doğum yerinin önüne 2-3 harflik artık ekler ("DEN NAZILLI") — çok kelimeli yerde baştaki kısa parça atılır
const cleanPlaceOcr = (s) => { const w = String(s || '').trim().split(/\s+/).filter(Boolean); if (w.length > 1 && w[0].replace(/[^\p{L}]/gu, '').length <= 3) w.shift(); return w.join(' '); };
const placeTr = (x0) => {
  if (!x0) return '';
  const x = cleanPlaceOcr(x0);
  const n = normTr(x);
  return TR_ILLER.find(p => normTr(p) === n) || PLACE_ALIAS[n] || titleCaseTr(String(x).trim());
};

// TC Kimlik No algoritma kontrolü (11 hane, 0 ile başlamaz, kontrol basamakları)
const isValidTc = (tc) => {
  const t = String(tc || '').trim();
  if (!/^[1-9]\d{10}$/.test(t)) return false;
  const d = t.split('').map(Number);
  const d10 = ((d[0] + d[2] + d[4] + d[6] + d[8]) * 7 - (d[1] + d[3] + d[5] + d[7])) % 10;
  return ((d10 + 10) % 10) === d[9] && d.slice(0, 10).reduce((a, b) => a + b, 0) % 10 === d[10];
};

// Kayıttaki isim, belgeden okunan doğru Türkçe yazımla düzeltilebilir mi? İki isim harf farkı dışında birebir aynı
// (normTr) ve okunan isim daha doğruysa: İ/ı ayrımı yapıyor ("Merıç" → "Meriç") ya da kayıt hiç Türkçe harf içermiyor,
// okunan içeriyor (Excel'den "Osman Gulgel" → "Osman Gülgel").
const canHealName = (oldName, readName, rawRead) => !!readName && oldName !== readName && normTr(oldName) === normTr(readName)
  && (TR_DOTTED.test(rawRead) || (!TR_LETTERS.test(oldName) && TR_LETTERS.test(readName)));
// İsim düzeltilirken kayıtta İ/ı ile doğru yazılmış kelime korunur: okunan "ERYILMAZ" (I belirsiz) yerine kayıttaki "Eryılmaz"
const keepDotted = (readPart, storedFull) => {
  const byKey = {}; String(storedFull || '').split(/\s+/).filter(Boolean).forEach(w => { byKey[normTr(w)] = w; });
  return String(readPart || '').split(/\s+/).filter(Boolean).map(w => {
    const st = byKey[normTr(w)];
    if (st && TR_DOTTED.test(st) && !TR_DOTTED.test(w)) return titleCaseTr(st);
    // Tamamı büyük harf ama I içermeyen kelimede belirsizlik yok ("AĞAOĞLU" → "Ağaoğlu"); I'lı kelime olduğu gibi kalır
    return w === w.toLocaleUpperCase('tr-TR') && !/I/.test(w) ? titleCaseTr(w) : w;
  }).join(' ');
};
// TC / pasaport / doğum tarihi olmayan "ince" kayıt (Excel'den ya da elle sadece isimle açılmış): aynı isimde TEK ise
// belge o kayda işlenir — yoksa tura bağlı kayıt boş kalıp belge ayrı bir mükerrer müşteriye gidiyordu.
const thinMatch = (custs, fn, ln) => {
  const key = normTr(`${fn} ${ln}`);
  const hits = custs.filter(c => normTr(`${c.firstName || ''} ${c.lastName || ''}`) === key);
  if (hits.length !== 1) return null;
  const c = hits[0]; let p = []; try { p = JSON.parse(c.passports || '[]'); } catch {}
  return !String(c.tcKimlik || '').trim() && !c.birthDate && !(Array.isArray(p) && p.some(x => x && x.passportNo)) ? c : null;
};

// 🪪 T.C. kimlik kartı: GÖRSEL SAKLANMAZ — yalnız ad-soyad, doğum tarihi ve TC kimlik no alınır.
// Müşteri TC ile, yoksa ad-soyad + doğum tarihiyle bulunur; dolu alanların üzerine yazılmaz (TC farklıysa durur).
const saveIdCard = async (db, custs, json) => {
  const ref = db.collection('customers');
  const [fn, ln] = namePairForSave(cleanInvalidName(json.firstName || ''), cleanInvalidName(json.lastName || ''));
  const tc = String(json.tcKimlik || '').replace(/\D/g, '');
  const tcOk = isValidTc(tc);
  const isYmd = (x) => /^\d{4}-\d{2}-\d{2}$/.test(String(x || ''));
  const birth = isYmd(json.birthDate) ? json.birthDate : '';
  if (!fn || !ln) return { text: '⚠️ Ad / soyad okunamadı — kayıt yapılmadı. Kartın ön yüzünü net çekip tekrar gönderin.', custId: null };
  const tcWarn = tc && !tcOk ? `\n⚠️ TC geçersiz okundu (${tc}) — kaydedilmedi, net fotoğrafla tekrar gönderin` : '';

  let cust = tcOk ? custs.find(c => String(c.tcKimlik || '').trim() === tc) : null;
  if (cust && !namesMatch(`${fn} ${ln}`, `${cust.firstName || ''} ${cust.lastName || ''}`)) {
    return { text: `⛔ TC ${tc} zaten "${cust.firstName} ${cust.lastName}" adına kayıtlı, okunan isim "${fn} ${ln}".\nTC veya isim yanlış okunmuş olabilir. Kayıt yapılmadı, CRM'den kontrol edin.`, custId: null };
  }
  if (!cust && birth) {
    const same = custs.filter(c => c.birthDate === birth && namesMatch(`${fn} ${ln}`, `${c.firstName || ''} ${c.lastName || ''}`));
    if (same.length > 1) return { text: `⚠️ Aynı ad-soyad ve doğum tarihiyle ${same.length} kayıt var — hangisi olduğu belli değil, kayıt yapılmadı. CRM'den kontrol edin.`, custId: null };
    if (same.length === 1) {
      const ex = String(same[0].tcKimlik || '').trim();
      if (tcOk && isValidTc(ex) && ex !== tc) return { text: `⛔ "${same[0].firstName} ${same[0].lastName}" kaydındaki TC (${ex}) okunan TC'den (${tc}) farklı — kayıt yapılmadı, CRM'den kontrol edin.`, custId: null };
      cust = same[0];
    }
  }
  let thinNote = '';
  if (!cust) { cust = thinMatch(custs, fn, ln); if (cust) thinNote = '\nℹ️ TC ve doğum tarihi olmayan aynı isimli kayda (ör. Excel listesinden) işlendi.'; }

  if (cust) {
    const id = cust.id || cust._docId;
    const oldName = `${cust.firstName || ''} ${cust.lastName || ''}`.trim(), readName = `${fn} ${ln}`;
    const healName = canHealName(oldName, readName, `${json.firstName || ''}${json.lastName || ''}`);
    const patch = {}, changed = [];
    if (healName) { patch.firstName = fn; patch.lastName = ln; changed.push(`isim düzeltildi (eski: ${oldName})`); }
    if (tcOk && !isValidTc(cust.tcKimlik)) { patch.tcKimlik = tc; changed.push(cust.tcKimlik ? `TC ${cust.tcKimlik} → ${tc}` : 'TC eklendi'); }
    if (birth && !cust.birthDate) { patch.birthDate = birth; changed.push('doğum tarihi eklendi'); }
    const diffBirth = birth && cust.birthDate && cust.birthDate !== birth ? `\n⚠️ Kayıttaki doğum tarihi (${dmy(cust.birthDate)}) kimlikten farklı (${dmy(birth)}) — değiştirilmedi, kontrol edin` : '';
    const name = `${healName ? fn : cust.firstName} ${healName ? ln : cust.lastName}`;
    const out = { custId: id, custName: name, custPhone: cust.phone || '', custEmail: cust.email || '' };
    if (!Object.keys(patch).length) return { text: `✅ *Zaten güncel*\n👤 ${name}\n🪪 Kimlik bilgileri kayıttakiyle aynı.${diffBirth}${tcWarn}`, ...out };
    await ref.doc(String(id)).set({ ...patch, updatedAt: new Date().toISOString() }, { merge: true });
    return { text: `✅ *Güncellendi*\n👤 ${name}\n🔄 ${changed.join(' · ')}${diffBirth}${tcWarn}${thinNote}\n🔒 Kimlik görseli kaydedilmedi`, ...out };
  }

  const id = genId();
  await ref.doc(String(id)).set({
    id, firstName: fn, lastName: ln, birthDate: birth, birthPlace: '', tcKimlik: tcOk ? tc : '', gender: '',
    phone: '', email: '', city: '', sector: '', companyName: '', notes: '', tkMemberNo: '', tags: '[]', activities: '[]',
    passports: '[]', schengenVisas: '[]', usaVisa: '{}', verified: false, createdBy: 'Telegram Bot (kimlik)',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
  });
  return { text: `✅ *Yeni müşteri*\n👤 ${fn} ${ln}${tcOk ? `\n🆔 ${tc}` : ''}${tcWarn}\n🔒 Kimlik görseli kaydedilmedi`, custId: String(id), custName: `${fn} ${ln}`, custPhone: '', custEmail: '' };
};

const savePassport = async (db, custs, json, img) => {
  // MRZ doğrulanamadı ve okunan veride bariz hata var → yanlış numara/tarih kaydetme, yeniden istet
  const sus = passportSuspicious(json);
  if (sus.length) return { text: `⚠️ *Pasaport net okunamadı — kaydedilmedi*\n👤 ${json.firstName || ''} ${json.lastName || ''}\n• ${sus.join('\n• ')}\n\n📸 Alttaki iki MRZ satırı (<<<< olan satırlar) tam ve net görünecek şekilde tekrar gönderin.`, custId: null };
  if (json.birthPlace) json.birthPlace = placeTr(json.birthPlace);
  const bpLine = json.birthPlace ? `\n📍 Doğum yeri: ${json.birthPlace}` : '';
  const ref = db.collection('customers');

  // İsim temizleme: "İMZA ATAMAZ" gibi geçersiz kelimeler + "TUR" ülke kodu
  if (json.firstName) json.firstName = cleanInvalidName(json.firstName);
  if (json.lastName) {
    json.lastName = cleanInvalidName(json.lastName);
    json.lastName = stripCountryCode(json.lastName, json.nationality);
  }

  const [fn, ln] = namePairForSave(json.firstName, json.lastName); // MRZ "ISMAIL" olduğu gibi kalır; belgede İ/ı varsa ad+soyad birlikte (bkz. tr.js)

  // Müşteri bul: TC → pasaport no (isimle eşleştirme YOK — TC farklıysa farklı kişi)
  let cust = null;
  if (json.tcKimlik) cust = custs.find(c => String(c.tcKimlik || '').trim() === String(json.tcKimlik).trim());
  // TC eşsizdir: aynı TC başka isimle kayıtlıysa TC ya da isim yanlış okunmuştur — başkasının kaydına yazma
  if (cust && !namesMatch(`${fn} ${ln}`, `${cust.firstName || ''} ${cust.lastName || ''}`)) {
    return { text: `⛔ TC ${json.tcKimlik} zaten "${cust.firstName} ${cust.lastName}" adına kayıtlı, okunan isim "${fn} ${ln}".\nTC eşsizdir — TC veya isim yanlış okunmuş olabilir. Kayıt yapılmadı, CRM'den kontrol edin.`, custId: null };
  }
  let byPassport = false;
  if (!cust && json.passportNo) {
    cust = custs.find(c => {
      let p = []; try { p = JSON.parse(c.passports || '[]'); } catch {}
      return p.some(x => x.passportNo === json.passportNo);
    });
    byPassport = !!cust;
  }
  // Pasaport no ile bulunan kayıt: isim de tutmalı. Kayıttaki isim okunanın EKSİK hali ise ("Eryılmaz Agaoglu" ⊂
  // "Özcan Ağaoğlu Eryılmaz") aynı kişidir, isim pasaporttaki gibi düzeltilir. Hiç örtüşmüyorsa başkasının kaydına yazılmaz.
  let fullHeal = false;
  if (byPassport && !namesMatch(`${fn} ${ln}`, `${cust.firstName || ''} ${cust.lastName || ''}`)) {
    const rw = normTr(`${fn} ${ln}`).split(/\s+/).filter(Boolean), cw = normTr(`${cust.firstName || ''} ${cust.lastName || ''}`).split(/\s+/).filter(Boolean);
    if (cw.length >= 2 && cw.every(w => rw.includes(w))) fullHeal = true;
    else return { text: `⛔ Pasaport No "${json.passportNo}" CRM'de "${cust.firstName} ${cust.lastName}" adına kayıtlı, okunan isim "${fn} ${ln}".\nİsimler tutmuyor — pasaport no ya da isim yanlış okunmuş olabilir. Kayıt yapılmadı, CRM'den kontrol edin.`, custId: null };
  }
  // Kayıttaki geçerli TC, okunan geçerli TC'den farklıysa (pasaport no ile bulunduysa olabilir) üzerine yazma
  if (cust && isValidTc(json.tcKimlik) && isValidTc(cust.tcKimlik) && String(cust.tcKimlik).trim() !== String(json.tcKimlik).trim()) {
    return { text: `⛔ "${cust.firstName} ${cust.lastName}" kaydındaki TC (${cust.tcKimlik}) pasaporttan okunan TC'den (${json.tcKimlik}) farklı. Kayıt yapılmadı, CRM'den kontrol edin.`, custId: null };
  }

  // Pasaport No tekrar kontrol
  if (json.passportNo) {
    const dup = custs.find(c => {
      if (cust && c.id === cust.id) return false;
      let p = []; try { p = JSON.parse(c.passports || '[]'); } catch {}
      return p.some(x => x.passportNo === json.passportNo);
    });
    if (dup) return { text: `⛔ Pasaport No "${json.passportNo}" zaten "${dup.firstName} ${dup.lastName}" kayıtlı!`, custId: null };
  }

  // TC/pasaport no ile bulunamadı ama aynı ad-soyad + doğum tarihi var → TC/pasaport no yanlış okunmuş olabilir;
  // mükerrer müşteri açma (Gonca Aktekın vakası: TC 3 hane eksik, pasaport no hatalı okundu)
  let renewNote = '';
  if (!cust && json.birthDate) {
    const same = custs.filter(c => c.birthDate === json.birthDate && namesMatch(`${fn} ${ln}`, `${c.firstName || ''} ${c.lastName || ''}`));
    // Tek eşleşme → aynı kişinin yeni (yenilenen) pasaportu, mevcut kayda ekle. Sadece okunan TC GEÇERLİ ve
    // kayıttaki geçerli TC'den FARKLIYSA durulur (aynı ad + doğum tarihli iki ayrı kişi olabilir).
    // TC okunamadıysa / geçersiz okunduysa kayıttaki TC korunur (Bekir Kerem Can vakası: pasaport yenilendi, TC okunmadı).
    const readTc = String(json.tcKimlik || '').trim();
    const exTc = same.length === 1 ? String(same[0].tcKimlik || '').trim() : '';
    const tcConflict = isValidTc(readTc) && isValidTc(exTc) && readTc !== exTc;
    if (same.length === 1 && !tcConflict) {
      cust = same[0];
      renewNote = `\nℹ️ TC/pasaport no ile bulunamadı; aynı ad-soyad + doğum tarihli kayda eklendi${isValidTc(exTc) && readTc !== exTc ? ` (kayıttaki TC ${exTc} korundu)` : ''}. Pasaport no'yu kontrol edin.`;
    } else if (same.length) {
      const list = same.map(c => { let p = []; try { p = JSON.parse(c.passports || '[]'); } catch {} return `• ${c.firstName} ${c.lastName} (TC: ${c.tcKimlik || 'YOK'}, Pasaport: ${p.map(x => x.passportNo).filter(Boolean).join(', ') || '-'})`; }).join('\n');
      return { text: `⚠️ Aynı ad-soyad ve doğum tarihiyle kayıt var:\n${list}\n\nOkunan: TC ${json.tcKimlik || '-'}, Pasaport ${json.passportNo || '-'} — yanlış okunmuş olabilir. Mükerrer kayıt açılmadı; CRM'den kontrol edin.`, custId: null };
    }
  }
  if (!cust) { cust = thinMatch(custs, fn, ln); if (cust) renewNote = '\nℹ️ TC, pasaport ve doğum tarihi olmayan aynı isimli kayda (ör. Excel listesinden) işlendi.'; }
  const tcWarn = json.tcKimlik && !isValidTc(json.tcKimlik) ? `\n⚠️ TC geçersiz görünüyor (${json.tcKimlik}) — CRM'den kontrol edin` : '';

  // Görsel ancak kayıt gerçekten değişecekse yüklenir (aynı pasaport tekrar gelince Storage'a kopya birikmesin)
  const pp = {
    id: genId(), nationality: isForeignNat(json.nationality) ? json.nationality : 'Türkiye',
    passportType: detectPT(json.passportNo, isForeignNat(json.nationality)), passportNo: json.passportNo || '',
    issueDate: json.issueDate || '', expiryDate: json.expiryDate || '',
    createdAt: new Date().toISOString()
  };


  if (cust) {
    let ps = []; try { ps = JSON.parse(cust.passports || '[]'); } catch {}
    const i = ps.findIndex(p => p.passportNo && p.passportNo === json.passportNo);
    const custDocId2 = cust.id || cust._docId;
    if (!custDocId2) return { text: `⚠️ Müşteri ID bulunamadı`, custId: null };
    // Kayıttaki isim eski kodla bozulmuşsa ("Merıç Emıroglu") pasaporttan okunan doğru Türkçe yazımla düzelt.
    // Sadece okunan isim İ/ı ayrımı yapıyorsa ve iki isim harf farkı dışında birebir aynıysa (başka kişiyle karışmaz).
    const oldName = `${cust.firstName || ''} ${cust.lastName || ''}`.trim(), readName = `${fn} ${ln}`.trim();
    const healName = fn && ln && (fullHeal || canHealName(oldName, readName, `${json.firstName || ''}${json.lastName || ''}`));
    const custOut = { custId: custDocId2, custName: `${healName ? keepDotted(fn, oldName) : cust.firstName} ${healName ? keepDotted(ln, oldName) : cust.lastName}`, custPhone: cust.phone || '', custEmail: cust.email || '' };

    // ✅ Zaten güncel: aynı pasaport no, okunan tarihler ve kişi bilgileri kayıttakiyle aynı, görsel de var →
    // hiçbir şey yazılmaz, görsel yüklenmez. Okunamayan (boş) alan "fark" sayılmaz.
    const same = (read, stored, norm = (x) => String(x || '').trim()) => !read || norm(read) === norm(stored);
    const ex = i >= 0 ? ps[i] : null;
    const readTcOk = isValidTc(json.tcKimlik) ? json.tcKimlik : '';
    if (ex && ex.image && !healName
      && same(json.expiryDate, ex.expiryDate) && same(json.issueDate, ex.issueDate)
      && same(json.birthDate, cust.birthDate) && same(readTcOk, cust.tcKimlik)
      && same(json.birthPlace, cust.birthPlace, normTr) && same(json.gender, cust.gender)) {
      return { text: `✅ *Zaten güncel*\n👤 ${cust.firstName} ${cust.lastName}\n📘 ${json.passportNo} — bilgiler kayıttakiyle aynı, tekrar yüklenmedi.${passportExpiryWarn(json.expiryDate || ex.expiryDate)}`, ...custOut };
    }

    pp.image = await toStorage(img, 'pasaport');
    // Okunamayan (boş) alanlar kayıttaki değeri silmesin
    const ppSet = Object.fromEntries(Object.entries(pp).filter(([, v]) => v));
    if (i >= 0) ps[i] = { ...ps[i], ...ppSet, id: ps[i].id, createdAt: ps[i].createdAt || pp.createdAt, updatedAt: pp.createdAt }; else ps.unshift(pp);
    // Neyin değiştiğini söyle (yeni pasaport mu, tarih mi düzeldi)
    const changed = [];
    if (!ex) changed.push('yeni pasaport eklendi');
    else {
      if (json.expiryDate && json.expiryDate !== ex.expiryDate) changed.push(`bitiş ${dmy(ex.expiryDate) || '-'} → ${dmy(json.expiryDate)}`);
      if (json.issueDate && json.issueDate !== ex.issueDate) changed.push(`veriliş ${dmy(ex.issueDate) || '-'} → ${dmy(json.issueDate)}`);
      if (!ex.image) changed.push('pasaport görseli eklendi');
    }
    if (json.birthDate && json.birthDate !== cust.birthDate) changed.push(cust.birthDate ? `⚠️ doğum tarihi ${dmy(cust.birthDate)} → ${dmy(json.birthDate)}` : 'doğum tarihi eklendi');
    if (readTcOk && readTcOk !== String(cust.tcKimlik || '')) changed.push(cust.tcKimlik ? `TC ${cust.tcKimlik} → ${readTcOk}` : 'TC eklendi');
    if (json.birthPlace && !cust.birthPlace) changed.push('doğum yeri eklendi');
    const hFn = keepDotted(fn, oldName), hLn = keepDotted(ln, oldName);
    if (healName) { cust = { ...cust, firstName: hFn, lastName: hLn }; }
    await ref.doc(custDocId2).set({
      ...(healName ? { firstName: hFn, lastName: hLn } : {}),
      birthDate: json.birthDate || cust.birthDate || '',
      birthPlace: json.birthPlace || cust.birthPlace || '',
      tcKimlik: (isValidTc(json.tcKimlik) ? json.tcKimlik : '') || cust.tcKimlik || json.tcKimlik || '',
      gender: json.gender || cust.gender || '',
      passports: JSON.stringify(ps),
      verified: false
    }, { merge: true });
    return { text: `✅ *Güncellendi*\n👤 ${cust.firstName} ${cust.lastName}${healName ? `\n✏️ İsim düzeltildi (eski: ${oldName})` : ''}\n📘 ${json.passportNo}${changed.length ? `\n🔄 ${changed.join(' · ')}` : ''}${bpLine}${tcWarn}${renewNote}${passportExpiryWarn(json.expiryDate)}`, ...custOut };
  } else {
    pp.image = await toStorage(img, 'pasaport');
    const id = genId();
    await ref.doc(String(id)).set({
      id, firstName: fn, lastName: ln,
      birthDate: json.birthDate || '', birthPlace: json.birthPlace || '',
      tcKimlik: json.tcKimlik || '', gender: json.gender || '',
      phone: '', email: '', city: '', sector: '', companyName: '', notes: '',
      tkMemberNo: '', tags: '[]', activities: '[]',
      passports: JSON.stringify([pp]), schengenVisas: '[]', usaVisa: '{}',
      verified: false, createdBy: 'Telegram Bot',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    });
    return { text: `✅ *Yeni müşteri*\n👤 ${fn} ${ln}\n📘 ${json.passportNo}${bpLine}${tcWarn}${passportExpiryWarn(json.expiryDate)}`, custId: String(id), custName: `${fn} ${ln}`, custPhone: '', custEmail: '' };
  }
};

// Vize görseli gelince müşterinin açık vize başvurusunu "Onay" durumuna geçirir.
// Açık = onay/red/iptal olmayan. Aynı türde (schengen/usa) birden fazla açık başvuru varsa önce ülkesi
// tutan, sonra en yeni olan seçilir. Onay durumu CRM Ayarlar → Vize Başvuru Durumları'ndan okunur.
// Başvuru bulunamazsa hiçbir şey değiştirmez; sonuç Telegram cevabına tek satır olarak eklenir.
const approveVisaApp = async (db, custDocId, categoryId, country) => {
  try {
    const trl = normTr; // Türkçe karakter kuralı: 'IPTAL'/'İptal' → 'iptal' (desenler ASCII)
    const statuses = await getVisaStatuses(db);
    const target = statuses.find(st => /onay/.test(trl(st)));
    if (!target) return '';
    // CRM müşteri id'si sayı olarak da saklanmış olabilir
    const ids = [String(custDocId)];
    if (/^\d+$/.test(String(custDocId))) ids.push(Number(custDocId));
    const snap = await db.collection('visa_applications').where('customerId', 'in', ids).get();
    const open = snap.docs
      .map(d => ({ ref: d.ref, ...d.data() }))
      .filter(v => (v.categoryId || v.category || 'schengen') === categoryId)
      .filter(v => !/onay|red|iptal/.test(trl(v.status)));
    if (!open.length) return '\nℹ️ Açık vize başvurusu bulunamadı — durum değiştirilmedi.';
    // Ülke biliniyorsa sadece ülkesi tutan (ya da ülkesi boş) başvuru onaylanır — başka ülkenin
    // başvurusunu yanlışlıkla onaylamamak için
    const want = trl(country);
    const cands = want ? open.filter(v => !v.country || trl(v.country) === want) : open;
    if (!cands.length) return `\nℹ️ ${country} için açık başvuru yok (açık: ${open.map(v => v.country || '?').join(', ')}) — durum değiştirilmedi.`;
    cands.sort((a, b) => {
      const ca = want && trl(a.country) === want ? 1 : 0, cb = want && trl(b.country) === want ? 1 : 0;
      if (ca !== cb) return cb - ca;
      return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    });
    const v = cands[0];
    await v.ref.set({ status: target, approvedAt: new Date().toISOString(), approvedBy: 'Telegram Bot', updatedAt: new Date().toISOString() }, { merge: true });
    return `\n🎉 Vize başvurusu *${target}* durumuna alındı${v.country ? ` (${v.country})` : ''}`;
  } catch (e) {
    console.error('[BOT] Vize başvurusu onaylanamadı:', e.message);
    return '\n⚠️ Vize başvurusu durumu güncellenemedi — CRM\'den elle güncelleyin.';
  }
};

// 🪪 Oturma izni (AB/Schengen ülkesi): müşterinin residencePermits listesine; aynı kart no varsa güncellenir.
// Geçerli bir Schengen ülkesi oturma izni, Schengen'e vizesiz giriş sağlar (CRM tur listesinde gösterilir).
const saveResidence = async (db, custs, json, img) => {
  json.country = normalizeCountry(json.country);
  if (json.firstName) json.firstName = cleanInvalidName(json.firstName);
  if (json.lastName) json.lastName = cleanInvalidName(json.lastName);
  let matches = custs.filter(c => namesMatch(`${json.firstName} ${json.lastName}`, `${c.firstName || ''} ${c.lastName || ''}`));
  if (matches.length > 1 && json.birthDate) { const b = matches.filter(c => c.birthDate === json.birthDate); if (b.length) matches = b; }
  const newRp = async () => ({ id: genId(), country: json.country || '', permitNo: json.permitNo || '', category: json.category || '',
    issueDate: json.issueDate || '', expiryDate: json.expiryDate || '', image: await toStorage(img, 'oturma'), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  if (!matches.length) {
    // Kayıtlı değil: müşteri oturma izninden açılır (pasaport şart değil)
    const [fn, ln] = namePairForSave(json.firstName || '', json.lastName || '');
    if (!fn || !ln) return '⚠️ Kartta ad/soyad okunamadı — müşteri açılmadı. Fotoğrafı daha net çekip tekrar gönderin.';
    const id = genId();
    await db.collection('customers').doc(String(id)).set({
      id, firstName: fn, lastName: ln, birthDate: json.birthDate || '', birthPlace: '', tcKimlik: '', gender: '',
      phone: '', email: '', city: '', sector: '', companyName: '', notes: '', tkMemberNo: '', tags: '[]', activities: '[]',
      passports: '[]', schengenVisas: '[]', usaVisa: '{}', residencePermits: JSON.stringify([await newRp()]), verified: false, createdBy: 'Telegram Bot (oturma izni)',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    });
    return `✅ *Yeni müşteri* + oturma izni\n👤 ${fn} ${ln}${json.birthDate ? `\n🎂 ${dmy(json.birthDate)}` : ''}`;
  }
  if (matches.length > 1) return `⚠️ "${json.firstName} ${json.lastName}" adında ${matches.length} müşteri var:\n${matches.map(m => `• ${m.firstName} ${m.lastName}${m.birthDate ? ` (${dmy(m.birthDate)})` : ''}`).join('\n')}\n\nAyırt edilemiyor — CRM'den elle ekleyin.`;
  const cust = matches[0];
  let list = []; try { list = JSON.parse(cust.residencePermits || '[]'); } catch {}
  if (!Array.isArray(list)) list = [];
  const old = json.permitNo ? list.find(x => x.permitNo === json.permitNo) : null;
  const rp = { id: old?.id || genId(), country: json.country || '', permitNo: json.permitNo || '', category: json.category || '',
    issueDate: json.issueDate || '', expiryDate: json.expiryDate || '', image: await toStorage(img, 'oturma'), createdAt: old?.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString() };
  list = old ? list.map(x => x.id === old.id ? rp : x) : [...list, rp];
  const patch = { residencePermits: JSON.stringify(list), updatedAt: new Date().toISOString() };
  if (!cust.birthDate && json.birthDate) patch.birthDate = json.birthDate;
  await db.collection('customers').doc(String(cust._docId || cust.id)).set(patch, { merge: true });
  const exp = json.expiryDate ? new Date(json.expiryDate + 'T00:00:00') : null;
  const st = exp && exp < new Date() ? '\n🔴 Süresi dolmuş!' : '';
  return `✅ Oturma izni ${old ? 'güncellendi' : 'eklendi'}\n👤 ${cust.firstName} ${cust.lastName}${st}`;
};

const saveSchengen = async (db, custs, json, img) => {
  const ref = db.collection('customers');

  // Ülke adını Türkçeye çevir
  json.country = normalizeCountry(json.country);

  // İsim temizleme: geçersiz kelimeler + "TUR" ülke kodu
  if (json.firstName) json.firstName = cleanInvalidName(json.firstName);
  if (json.lastName) {
    json.lastName = cleanInvalidName(json.lastName);
    json.lastName = stripCountryCode(json.lastName, 'TUR');
  }

  // İsim MRZ formatından gelmişse Türkçeye çevir (GUEL → GÜL, OEZ → ÖZ)
  // Ama riskli — gerçekten "UE" içeren isim olabilir. Sadece tam kelimeler için.
  // Önce müşteri eşleşmesi denenecek, bulamazsa orijinal halini koru.
  const rawFirst = json.firstName || '';
  const rawLast = json.lastName || '';

  // ===== Sanity check - AI hatalarını yakala =====
  const warnings = [];
  if (json.visaNumber && json.passportNo && json.visaNumber === json.passportNo) {
    warnings.push('⚠️ Vize No ve Pasaport No aynı okundu (AI karıştırmış olabilir)');
  }
  if (json.startDate && json.endDate && json.startDate === json.endDate) {
    warnings.push(`⚠️ Giriş ve çıkış tarihi aynı: ${dmy(json.startDate)}`);
  }
  const checkYear = (d, label) => {
    if (!d) return;
    const y = parseInt(d.substring(0, 4));
    if (y < 2020 || y > 2035) warnings.push(`⚠️ ${label} yıl şüpheli: ${d}`);
  };
  checkYear(json.startDate, 'Giriş');
  checkYear(json.endDate, 'Çıkış');
  if (json.startDate && json.endDate && new Date(json.endDate) < new Date(json.startDate)) {
    warnings.push(`⚠️ Çıkış tarihi girişten önce: ${dmy(json.startDate)} → ${dmy(json.endDate)}`);
  }

  // Önce pasaport no ile bul, sonra isim
  let cust = null;
  if (json.passportNo) {
    cust = custs.find(c => {
      let p = []; try { p = JSON.parse(c.passports || '[]'); } catch {}
      return p.some(x => x.passportNo === json.passportNo);
    });
  }
  if (!cust) {
    const matches = custs.filter(c => namesMatch(`${json.firstName} ${json.lastName}`, `${c.firstName || ''} ${c.lastName || ''}`));
    if (matches.length === 1) cust = matches[0];
    else if (matches.length > 1) {
      const list = matches.map(m => `• ${m.firstName} ${m.lastName} (TC: ${m.tcKimlik || 'YOK'})`).join('\n');
      return `⚠️ "${json.firstName} ${json.lastName}" adında ${matches.length} müşteri var:\n${list}\n\nTC ile ayırt edilemiyor — önce pasaportu yükleyin.`;
    }
  }
  if (!cust) return `⚠️ "${json.firstName} ${json.lastName}" bulunamadı!\nÖnce pasaportu yükleyin.`;

  // Vize No tekrar kontrol
  if (json.visaNumber) {
    const dup = custs.find(c => {
      if (c.id === cust.id) return false;
      let v = []; try { v = JSON.parse(c.schengenVisas || '[]'); } catch {}
      return v.some(x => x.visaNumber === json.visaNumber);
    });
    if (dup) return `⛔ Vize No "${json.visaNumber}" zaten "${dup.firstName} ${dup.lastName}" kayıtlı!`;
  }

  let vs = []; try { vs = JSON.parse(cust.schengenVisas || '[]'); } catch {}
  // Vize kaydında isim olarak müşterinin kayıtlı (Türkçe) ismini kullan
  // AI MRZ'den "GUEL" okuduysa, müşteride "GÜL" yazıyor — Türkçesini koru
  const vd = {
    id: genId(), visaFirstName: cust.firstName || json.firstName || '', visaLastName: cust.lastName || json.lastName || '',
    country: json.country || '', visaNumber: json.visaNumber || '',
    entryType: json.entryType || '', startDate: json.startDate || '', endDate: json.endDate || '',
    stayDuration: json.stayDuration || '', image: await toStorage(img, 'schengen'),
    createdAt: new Date().toISOString()
  };
  const i = json.visaNumber ? vs.findIndex(v => v.visaNumber === json.visaNumber) : -1;
  if (i >= 0) vs[i] = { ...vs[i], ...vd, id: vs[i].id }; else vs.unshift(vd);
  const custDocId = cust.id || cust._docId;
  if (!custDocId) { console.error('Müşteri ID boş:', cust.firstName, cust.lastName); return `⚠️ Müşteri ID bulunamadı: ${cust.firstName} ${cust.lastName}`; }
  await ref.doc(custDocId).set({ schengenVisas: JSON.stringify(vs), verified: false }, { merge: true });
  let response = `✅ *Schengen vizesi eklendi*\n👤 ${cust.firstName} ${cust.lastName}\n🌍 ${json.country || '-'} | 🔢 ${json.visaNumber || '-'}\n📅 ${dmy(json.startDate) || '?'} → ${dmy(json.endDate) || '?'}`;
  if (json.entryType) response += `\n🚪 ${json.entryType} ${json.stayDuration ? `(${json.stayDuration} gün)` : ''}`;
  response += await approveVisaApp(db, custDocId, 'schengen', json.country);
  if (warnings.length > 0) response += `\n\n${warnings.join('\n')}\n\n👉 Vize bilgilerini CRM'den kontrol edin.`;
  return response;
};

const saveUsa = async (db, custs, json, img) => {
  const ref = db.collection('customers');
  let cust = null;
  if (json.passportNo) {
    cust = custs.find(c => {
      let p = []; try { p = JSON.parse(c.passports || '[]'); } catch {}
      return p.some(x => x.passportNo === json.passportNo);
    });
  }
  if (!cust) {
    const matches = custs.filter(c => namesMatch(`${json.firstName} ${json.lastName}`, `${c.firstName || ''} ${c.lastName || ''}`));
    if (matches.length === 1) cust = matches[0];
    else if (matches.length > 1) {
      const list = matches.map(m => `• ${m.firstName} ${m.lastName} (TC: ${m.tcKimlik || 'YOK'})`).join('\n');
      return `⚠️ "${json.firstName} ${json.lastName}" adında ${matches.length} müşteri var:\n${list}\n\nÖnce pasaportu yükleyin.`;
    }
  }
  if (!cust) return `⚠️ "${json.firstName} ${json.lastName}" bulunamadı!\nÖnce pasaportu yükleyin.`;

  const custDocId3 = cust.id || cust._docId;
  if (!custDocId3) return `⚠️ Müşteri ID bulunamadı`;
  await ref.doc(custDocId3).set({
    usaVisa: JSON.stringify({
      visaFirstName: json.firstName || '', visaLastName: json.lastName || '',
      issueDate: json.issueDate || '', endDate: json.endDate || '',
      image: await toStorage(img, 'abd_vize')
    }),
    verified: false
  }, { merge: true });
  const approved = await approveVisaApp(db, custDocId3, 'usa', ''); // ABD kategorisi zaten tek ülke
  return `✅ *ABD vizesi eklendi*\n👤 ${cust.firstName} ${cust.lastName}\n📅 Bitiş: ${dmy(json.endDate) || '-'}${approved}`;
};

// ========== FORMAT ==========
const fmtID = j => `🪪 Kimlik kartı · ${j.firstName||''} *${j.lastName||''}*${j.tcKimlik ? ` | 🆔 ${j.tcKimlik}` : ''}${j.birthDate ? `\n🎂 ${dmy(j.birthDate)}` : ''}`;
const fmtPP = j => `🛂 ${j.firstName||''} *${j.lastName||''}* | ${j.passportNo||'-'} | ${detectPT(j.passportNo, isForeignNat(j.nationality))}${isForeignNat(j.nationality) ? ` (${j.nationality})` : ''}\n📅 ${dmy(j.expiryDate)||'-'}${j.tcKimlik ? ` | 🆔 ${j.tcKimlik}` : ''}`;
const fmtRes = j => `🪪 Oturma izni · ${j.firstName||''} *${j.lastName||''}* | ${j.country||'-'} | ${j.permitNo||'-'}${j.category ? ` | ${j.category}` : ''}\n📅 Bitiş: ${dmy(j.expiryDate)||'-'}`;
const fmtSch = j => `🇪🇺 ${j.firstName||''} *${j.lastName||''}* | ${j.country||'-'} | ${j.visaNumber||'-'}\n📅 ${dmy(j.startDate)||'-'} → ${dmy(j.endDate)||'-'}`;
const fmtUsa = j => `🇺🇸 ${j.firstName||''} *${j.lastName||''}*\n📅 ${dmy(j.issueDate)||'-'} → ${dmy(j.endDate)||'-'}`;

// ========== VİZE BAŞVURUSU (Telegram butonlu akış) ==========
// Kategori tanımları — CRM'deki visaCategories ile birebir aynı id/label
const VISA_CATS = [
  { id: 'schengen', label: '🇪🇺 Schengen', country: '' },      // çok ülkeli — tür adından ülke çıkar
  { id: 'usa',      label: '🇺🇸 Amerika',  country: 'Amerika Birleşik Devletleri' },
  { id: 'russia',   label: '🇷🇺 Rusya',    country: 'Rusya' },
  { id: 'uk',       label: '🇬🇧 İngiltere', country: 'İngiltere' },
  { id: 'uae',      label: '🇦🇪 BAE',      country: 'Birleşik Arap Emirlikleri' },
  { id: 'china',    label: '🇨🇳 Çin',      country: 'Çin' },
  { id: 'other',    label: '🌍 Diğer',     country: '' }
];

// appSettings → visaDurations oku (CRM ile aynı Firestore)
// CRM config'i 'main' doc'una, ayarları 'app_settings' doc'una yazabiliyor — ikisini de dene
const getVisaDurations = async (db) => {
  try {
    // 1) config ile aynı doc: app_settings/main
    const m = await db.collection('app_settings').doc('main').get();
    if (m.exists && m.data()?.visaDurations) return m.data().visaDurations;
    // 2) app_settings/app_settings
    const a = await db.collection('app_settings').doc('app_settings').get();
    if (a.exists && a.data()?.visaDurations) return a.data().visaDurations;
    // 3) koleksiyondaki herhangi bir doc'ta visaDurations ara
    const snap = await db.collection('app_settings').get();
    for (const d of snap.docs) {
      if (d.data()?.visaDurations) return d.data().visaDurations;
    }
  } catch (e) { console.error('[BOT] visaDurations okunamadı:', e.message); }
  return {};
};

// appSettings → visaStatuses oku (Ayarlar → Vize Başvuru Durumları)
const getVisaStatuses = async (db) => {
  try {
    const m = await db.collection('app_settings').doc('main').get();
    if (m.exists && Array.isArray(m.data()?.visaStatuses) && m.data().visaStatuses.length) return m.data().visaStatuses;
    const a = await db.collection('app_settings').doc('app_settings').get();
    if (a.exists && Array.isArray(a.data()?.visaStatuses) && a.data().visaStatuses.length) return a.data().visaStatuses;
    const snap = await db.collection('app_settings').get();
    for (const d of snap.docs) {
      if (Array.isArray(d.data()?.visaStatuses) && d.data().visaStatuses.length) return d.data().visaStatuses;
    }
  } catch (e) { console.error('[BOT] visaStatuses okunamadı:', e.message); }
  return ['Evrak Topluyor']; // fallback
};

// Bir tür objesini normalize et (string veya {name, price, currency})
const normType = (d) => typeof d === 'string'
  ? { name: d, price: 0, currency: '€' }
  : { name: d.name || '', price: d.price || 0, currency: d.currency || '€' };

// Schengen tür adından ülkeyi çıkar ("Almanya Ticari" → "Almanya")
const countryFromTypeName = (name) => {
  const known = ['Almanya','Fransa','İtalya','İspanya','Hollanda','Belçika','Avusturya','Yunanistan','Portekiz','Polonya','Çekya','Macaristan','İsviçre','Danimarka','İsveç','Norveç','Finlandiya'];
  const n = normTr(name); // "Italya Ticari" / "ISVICRE" de tanınır (Türkçe karakter kuralı)
  for (const c of known) if (n.includes(normTr(c))) return c;
  return '';
};

// ===== İleri tarihli başvuru: Telegram'da takvimden tarih seçimi =====
// CRM'deki "İleri Tarihte Başvuru" alanına (processDate) yazar; vizeci o güne kadar başvuruyu yapmaz.
const TR_AYLAR = ['Ocak','Şubat','Mart','Nisan','Mayıs','Haziran','Temmuz','Ağustos','Eylül','Ekim','Kasım','Aralık'];
const trToday = () => new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Istanbul' }));
const ymdOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const fmtTr = (ymd) => { const [y, m, d] = String(ymd).split('-'); return `${d}.${m}.${y}`; };
// ym: 'YYYY-MM'. Geçmiş günler ve bugün seçilemez (ileri tarih = yarından itibaren)
// Telegram buton metni boş olamaz; görünmez karakter
const BLANK = '\u2800';
const calendarKb = (appId, ym) => {
  const now = trToday(); const todayYmd = ymdOf(now);
  const tmr = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1); // varsayılan: yarının ayı (ay sonunda boş takvim açılmasın)
  let [y, m] = (ym || `${tmr.getFullYear()}-${tmr.getMonth() + 1}`).split('-').map(Number);
  const first = new Date(y, m - 1, 1), days = new Date(y, m, 0).getDate();
  const prev = new Date(y, m - 2, 1), next = new Date(y, m, 1);
  const pYm = `${prev.getFullYear()}-${prev.getMonth() + 1}`, nYm = `${next.getFullYear()}-${next.getMonth() + 1}`;
  const canPrev = prev.getFullYear() * 12 + prev.getMonth() >= now.getFullYear() * 12 + now.getMonth();
  const rows = [[
    { text: canPrev ? '‹' : BLANK, callback_data: canPrev ? `va|cal|${appId}|${pYm}` : 'va|noop' },
    { text: `${TR_AYLAR[m - 1]} ${y}`, callback_data: 'va|noop' },
    { text: '›', callback_data: `va|cal|${appId}|${nYm}` },
  ], ['Pt', 'Sa', 'Ça', 'Pe', 'Cu', 'Ct', 'Pz'].map(t => ({ text: t, callback_data: 'va|noop' }))];
  let row = [], lead = (first.getDay() + 6) % 7; // pazartesi başlangıçlı
  for (let i = 0; i < lead; i++) row.push({ text: BLANK, callback_data: 'va|noop' });
  for (let d = 1; d <= days; d++) {
    const ymd = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    row.push(ymd > todayYmd ? { text: String(d), callback_data: `va|setd|${appId}|${ymd}` } : { text: '·', callback_data: 'va|noop' });
    if (row.length === 7) { rows.push(row); row = []; }
  }
  if (row.length) { while (row.length < 7) row.push({ text: BLANK, callback_data: 'va|noop' }); rows.push(row); }
  rows.push([{ text: '✖️ Vazgeç', callback_data: `va|fdx|${appId}` }]);
  return { inline_keyboard: rows };
};
const futureBtn = (appId, has) => ({ inline_keyboard: [[
  { text: has ? '📅 İleri tarihi değiştir' : '⏳ İleri tarihte başvurulacak', callback_data: `va|fd|${appId}` },
  ...(has ? [{ text: '🗑 İleri tarihi kaldır', callback_data: `va|clrd|${appId}` }] : [])
]] });

// visa_applications'a başvuru kaydet (CRM formData yapısıyla birebir)
const saveVisaApplication = async (db, cust, catId, typeObj, status) => {
  const cat = VISA_CATS.find(c => c.id === catId);
  const today = new Date().toISOString().split('T')[0];
  let country = cat?.country || '';
  if (catId === 'schengen') country = countryFromTypeName(typeObj.name) || '';
  const id = genId();
  const rec = {
    id,
    customerId: cust.id,
    customerName: cust.name || '',
    customerPhone: cust.phone || '',
    customerEmail: cust.email || '',
    category: catId,
    categoryId: catId,
    country,
    visaType: '',
    visaDuration: typeObj.name,
    visaPrice: typeObj.price || 0,
    visaCurrency: typeObj.currency || '€',
    applicationDate: today,
    appointmentDate: '',
    appointmentTime: '',
    pnr: '',
    label: '',
    processor: 'Paydos',
    paymentStatus: 'Ödenmedi',
    status: status || 'Evrak Topluyor',
    notes: '',
    price: typeObj.price || 0,
    cost: '',
    currency: typeObj.currency || '€',
    createdBy: 'Telegram Bot',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  // Varsayılan maliyet kalemleri (CRM getVisaCostDefaults ile aynı: kategori varsayılanı + türe özel değerler)
  try {
    const s = (await db.collection('app_settings').doc('main').get()).data() || {};
    rec.costs = { ...((s.visaCostDefaults || {})[catId] || {}), ...((((s.visaCostTypeDefaults || {})[catId]) || {})[typeObj.name] || {}) };
    rec.costCurrency = (s.visaCostDefaultCurrency || {})[catId] || '₺';
    // Her kalemin kendi para birimi (CRM getVisaCostDefaultCurrencies ile aynı: kalem birimi yoksa kategori birimi)
    const ownCur = (s.visaCostItemCurrency || {})[catId] || {};
    rec.costCurrencies = Object.fromEntries(Object.keys(rec.costs).map(k => [k, ownCur[k] || (s.visaCostDefaultCurrency || {})[catId] || '€']));
  } catch (e) { console.warn('[BOT] varsayılan maliyetler okunamadı:', e.message); }
  await db.collection('visa_applications').doc(String(id)).set(rec);
  return rec;
};

// Müşteriyi id ile getir (callback akışında)
const getCustomerById = async (db, custId) => {
  try {
    const doc = await db.collection('customers').doc(String(custId)).get();
    if (doc.exists) {
      const d = doc.data();
      return { id: doc.id, name: `${d.firstName || ''} ${d.lastName || ''}`.trim(), phone: d.phone || '', email: d.email || '', companyName: d.companyName || d.company || '' };
    }
  } catch (e) { console.error('[BOT] müşteri getirilemedi:', e.message); }
  return null;
};

// ========== YETKİ ==========
// Bot YALNIZ kayıtlı Telegram grubunda çalışır (vize grubu; varsa bildirim grubu). Özelden yazan kişiye,
// başka gruba ve buton tıklamalarına cevap verilmez. Grup henüz kayıtlı değilse ilk /grup yazılan grup kaydedilir.
const botAccess = (settings, chatId) => {
  const s = settings || {};
  const groups = [s.telegramVizeGrupId, s.telegramChatId].map(x => String(x || '').trim()).filter(Boolean);
  return { ok: !!chatId && groups.includes(String(chatId)), groups };
};
const denyText = () => 'ℹ️ Bu bot yalnız Paydos vize grubunda çalışır. Pasaport ve vizeleri gruba gönderin.';

// 📋 Telegram "Menü" düğmesindeki komut listesi (izinli sohbete, sürüm değişince bir kez kaydedilir)
const BOT_COMMANDS_VER = 1;
const BOT_COMMANDS = [
  { command: 'pasaport', description: 'Müşterinin pasaport görseli — ör. /pasaport önder taşçı' },
  { command: 'turpasaport', description: 'Turdaki herkesin pasaportu — ör. /turpasaport canton' },
  { command: 'bugun', description: 'Bugün iDATA/VFS başvurusu yapılacaklar' },
  { command: 'atama', description: 'Atama bekleyen başvurular' },
  { command: 'yardim', description: 'Bot nasıl kullanılır' },
];
const HELP_TEXT = [
  '🤖 Paydos vize botu',
  '',
  '📷 Pasaport, kimlik, oturma izni, Schengen/ABD vizesi fotoğrafını gruba atın → okunur, CRM\'de müşteriye kaydedilir.',
  '',
  '/pasaport Ad Soyad — pasaport görseli dosya olarak gelir (adın başı yeter: /pasaport ond taş)',
  '/turpasaport Tur adı — turdaki herkesin pasaportu; boş yazılırsa turlar listelenir',
  '/bugun — bugün iDATA/VFS başvurusu yapılacaklar',
  '/atama — atama bekleyen başvurular',
  '/ozet — haftalık sistem özetini (hatalar, işlemler, vize akışı) şimdi e-postayla gönder',
  '/mailtest — vize gelen kutusu testi: son 5 mail okunur, ne yapılacağı yazılır (hiçbir şey kaydedilmez)',
  '/cikanlar — bugün pasaportu iDATA\'ya gelenlerin listesi (her gün 17:00\'de vize grubuna kendiliğinden de gelir)',
  '/idatayeniden 40 — son 40 maildeki iDATA maillerini YENİDEN işler (kaçan/okunamayan randevu maillerini sonradan işlemek için; en çok 60)',
].join('\n');

// ========== WEBHOOK ==========
exports.telegramBot = functions
  .region('europe-west1')
  .runWith({ timeoutSeconds: 120, memory: '1GB', secrets: ['VIZE_EVRAK_SA'] })
  .https.onRequest(async (req, res) => {
  let _chatId = null, _lmid = null, _token = null;
  try {
    const cfg = await getConfig();
    const T = cfg.TOKEN, K = cfg.KEY;
    _token = T;
    if (!T || !K) { console.log('MISSING CONFIG: TOKEN=' + (T ? 'YES' : 'NO') + ' KEY=' + (K ? 'YES' : 'NO')); return res.status(200).send('OK'); }

    // ===== CALLBACK QUERY (buton tıklamaları — vize başvurusu akışı) =====
    const cq = req.body?.callback_query;
    if (cq) {
      try {
        const data = cq.data || '';
        const cbChatId = cq.message?.chat?.id;
        const cbMsgId = cq.message?.message_id;
        const parts = data.split('|'); // format: va|<step>|<...>
        const settingsCb = (await cfg.db.collection('app_settings').doc('main').get()).data() || {};
        if (!botAccess(settingsCb, cbChatId).ok) {
          await tg(T, 'answerCallbackQuery', { callback_query_id: cq.id, text: '⛔ Yetkiniz yok', show_alert: true });
          return res.status(200).send('OK');
        }
        // Telegram'a "aldım" bildir (spinner kapansın)
        await tg(T, 'answerCallbackQuery', { callback_query_id: cq.id });

        if (parts[0] === 'tr') {
          try { await require('./turekle').handleCallback({ db: cfg.db, token: T, chatId: cbChatId, msgId: cbMsgId, parts }); }
          catch (e) { console.error('[BOT] tura ekle:', e); await tg(T, 'sendMessage', { chat_id: cbChatId, text: '❌ Tura eklenemedi: ' + e.message }); }
          return res.status(200).send('OK');
        }

        if (parts[0] === 'pp') {
          try { await require('./pasaport').handleCallback({ db: cfg.db, token: T, chatId: cbChatId, parts }); }
          catch (e) { console.error('[BOT] pasaport düğmesi:', e); await tg(T, 'sendMessage', { chat_id: cbChatId, text: '❌ Pasaport gönderilemedi: ' + e.message }); }
          return res.status(200).send('OK');
        }

        if (parts[0] === 'va') {
          const step = parts[1];

          // 1) Pasaport sonrası "➕ Vize Başvurusu Ekle" → ülke seçimi göster
          if (step === 'cust') {
            const custId = parts[2];
            const rows = [];
            for (let i = 0; i < VISA_CATS.length; i += 2) {
              const row = [{ text: VISA_CATS[i].label, callback_data: `va|cat|${custId}|${VISA_CATS[i].id}` }];
              if (VISA_CATS[i + 1]) row.push({ text: VISA_CATS[i + 1].label, callback_data: `va|cat|${custId}|${VISA_CATS[i + 1].id}` });
              rows.push(row);
            }
            rows.push([{ text: '✖️ İptal', callback_data: `va|cancel|${custId}` }]);
            await tg(T, 'editMessageReplyMarkup', {
              chat_id: cbChatId, message_id: cbMsgId,
              reply_markup: { inline_keyboard: rows }
            });
            return res.status(200).send('OK');
          }

          // 2) Ülke seçildi → o kategorinin vize türlerini göster
          if (step === 'cat') {
            const custId = parts[2], catId = parts[3];
            const durations = await getVisaDurations(cfg.db);
            const types = (durations[catId] || []).map(normType).filter(t => t.name);
            if (!types.length) {
              await tg(T, 'editMessageReplyMarkup', {
                chat_id: cbChatId, message_id: cbMsgId,
                reply_markup: { inline_keyboard: [[{ text: '⬅️ Geri', callback_data: `va|cust|${custId}` }]] }
              });
              await tg(T, 'sendMessage', { chat_id: cbChatId, text: '⚠️ Bu kategoride tanımlı vize türü yok. CRM → Ayarlar → Vize Türleri\'nden ekleyin.' });
              return res.status(200).send('OK');
            }
            // Türleri butona diz — callback data'da index taşı (isim uzun olabilir, 64 byte limiti)
            const rows = [];
            types.forEach((t, idx) => {
              rows.push([{ text: `${t.name} · ${t.price}${t.currency}`, callback_data: `va|type|${custId}|${catId}|${idx}` }]);
            });
            rows.push([{ text: '⬅️ Geri', callback_data: `va|cust|${custId}` }]);
            await tg(T, 'editMessageReplyMarkup', {
              chat_id: cbChatId, message_id: cbMsgId,
              reply_markup: { inline_keyboard: rows }
            });
            return res.status(200).send('OK');
          }

          // 3) Tür seçildi → Almanya Schengen ise TİP sor, değilse direkt durum
          if (step === 'type') {
            const custId = parts[2], catId = parts[3], typeIdx = parseInt(parts[4], 10);
            const durations = await getVisaDurations(cfg.db);
            const types = (durations[catId] || []).map(normType).filter(t => t.name);
            const typeObj = types[typeIdx];
            const isSchengen = catId === 'schengen' && typeObj;
            if (isSchengen) {
              // Tip (başvuru sahibi durumu) sor — vizeevrak evrak listesi için gerekli
              const tipler = [
                { id: 'sirket_sahibi_ortagi', ad: 'Şirket Sahibi / Ortağı' },
                { id: 'sigortali_calisan', ad: 'Sigortalı Çalışan' },
                { id: 'emekli', ad: 'Emekli' },
                { id: 'ev_hanimi_bekar', ad: 'Ev Hanımı / Bekar (Çalışmayan)' },
              ];
              const rows = tipler.map((t, i) => [{ text: t.ad, callback_data: `va|tip|${custId}|${catId}|${typeIdx}|${i}` }]);
              rows.push([{ text: '⬅️ Geri', callback_data: `va|cat|${custId}|${catId}` }]);
              await tg(T, 'editMessageReplyMarkup', { chat_id: cbChatId, message_id: cbMsgId, reply_markup: { inline_keyboard: rows } });
              await tg(T, 'sendMessage', { chat_id: cbChatId, text: '👤 Başvuru sahibinin durumu? (evrak listesi buna göre hazırlanır)' });
              return res.status(200).send('OK');
            }
            // Almanya değil → tip yok, direkt durum listesi (tipIdx=-1)
            const statuses = await getVisaStatuses(cfg.db);
            const rows = statuses.map((s, idx) => [{ text: s, callback_data: `va|save|${custId}|${catId}|${typeIdx}|${idx}|-1` }]);
            rows.push([{ text: '⬅️ Geri', callback_data: `va|cat|${custId}|${catId}` }]);
            await tg(T, 'editMessageReplyMarkup', { chat_id: cbChatId, message_id: cbMsgId, reply_markup: { inline_keyboard: rows } });
            return res.status(200).send('OK');
          }

          // 3b) Tip seçildi (Almanya) → durum listesi
          if (step === 'tip') {
            const custId = parts[2], catId = parts[3], typeIdx = parseInt(parts[4], 10), tipIdx = parseInt(parts[5], 10);
            const statuses = await getVisaStatuses(cfg.db);
            const rows = statuses.map((s, idx) => [{ text: s, callback_data: `va|save|${custId}|${catId}|${typeIdx}|${idx}|${tipIdx}` }]);
            rows.push([{ text: '⬅️ Geri', callback_data: `va|type|${custId}|${catId}|${typeIdx}` }]);
            await tg(T, 'editMessageReplyMarkup', { chat_id: cbChatId, message_id: cbMsgId, reply_markup: { inline_keyboard: rows } });
            return res.status(200).send('OK');
          }

          // 4) Durum seçildi → CRM'e kaydet (+ Almanya ise vizeevrak'a da)
          if (step === 'save') {
            const custId = parts[2], catId = parts[3], typeIdx = parseInt(parts[4], 10), statusIdx = parseInt(parts[5], 10), tipIdx = parseInt(parts[6] ?? '-1', 10);
            const durations = await getVisaDurations(cfg.db);
            const types = (durations[catId] || []).map(normType).filter(t => t.name);
            const typeObj = types[typeIdx];
            const statuses = await getVisaStatuses(cfg.db);
            const status = statuses[statusIdx] || 'Evrak Topluyor';
            const cust = await getCustomerById(cfg.db, custId);
            if (!cust || !typeObj) {
              await tg(T, 'sendMessage', { chat_id: cbChatId, text: '❌ Başvuru oluşturulamadı (müşteri/tür bulunamadı).' });
              return res.status(200).send('OK');
            }
            // Çift dokunma koruması: butonları hemen kaldır; aynı müşteri + aynı tür için son 2 dakikada
            // bot'un açtığı başvuru varsa ikinciyi açma (Telegram'da hızlı iki dokunuş iki kayıt oluşturuyordu)
            await tg(T, 'editMessageReplyMarkup', { chat_id: cbChatId, message_id: cbMsgId, reply_markup: { inline_keyboard: [] } }).catch(() => {});
            try {
              const since = new Date(Date.now() - 2 * 60 * 1000).toISOString();
              const recent = await cfg.db.collection('visa_applications').where('customerId', '==', cust.id).get();
              const dup = recent.docs.map(d => d.data()).find(v => v.createdBy === 'Telegram Bot' && v.visaDuration === typeObj.name && String(v.createdAt || '') >= since);
              if (dup) {
                await tg(T, 'sendMessage', { chat_id: cbChatId, text: `ℹ️ ${cust.name} için "${typeObj.name}" başvurusu az önce zaten açıldı — tekrar açılmadı.` });
                return res.status(200).send('OK');
              }
            } catch (e) { console.warn('[BOT] tekrar kontrolü yapılamadı:', e.message); }
            const rec = await saveVisaApplication(cfg.db, cust, catId, typeObj, status);
            const catLabel = VISA_CATS.find(c => c.id === catId)?.label || catId;

            // Schengen (Almanya/İtalya/Fransa/Hollanda) → vizeevrak'a da başvuru aç
            let vizeEvrakMsg = '';
            const isSchengen = catId === 'schengen';
            if (isSchengen && tipIdx >= 0) {
              const TIP_IDS = ['sirket_sahibi_ortagi', 'sigortali_calisan', 'emekli', 'ev_hanimi_bekar'];
              const tipId = TIP_IDS[tipIdx] || 'sirket_sahibi_ortagi';
              const amacId = trHas(typeObj.name, 'turistik') ? 'turistik' : 'ticari'; // /turistik/i "TURİSTİK"i tanımaz
              try {
                const veId = await vizeEvrakBasvuruOlustur({
                  amacId, tipId,
                  adSoyad: cust.name || '',
                  telefon: cust.phone || '',
                  email: cust.email || '',
                  tcNo: cust.tcKimlik || '',
                  not: `Telegram bot — ${typeObj.name}`,
                  resitDegil: false,
                });
                try { await cfg.db.collection('visa_applications').doc(String(rec.id)).set({ evrakLink: `https://vize.paydostur.com/#/yukle/${veId}` }, { merge: true }); } catch (e) { console.warn('[VİZEEVRAK] link kayda yazılamadı:', e.message); } // otomatik maillerde {evrak_linki}
                const fb = (cust.companyName || cust.company) ? await firmaBelgeEkle(cfg.db, veId, cust.companyName || cust.company) : [];
                vizeEvrakMsg = `\n\n📁 *Vize Evrak* başvurusu da oluşturuldu.\n🔗 Müşteri linki:\nvize.paydostur.com/#/yukle/${veId}${fb.length ? `\n${fb.join('\n')}` : ''}`;
              } catch (e) {
                console.error('[VİZEEVRAK] başvuru hatası:', e);
                vizeEvrakMsg = `\n\n⚠️ Vize Evrak başvurusu oluşturulamadı: ${e.message}`;
              }
            }

            // Amerika vizesi → kişiye özel DS-160 formu linki üret (CRM'deki mantıkla aynı)
            if (catId === 'usa') {
              try {
                let ds160Url = 'https://ds160-paydos.netlify.app';
                try {
                  const s = await cfg.db.collection('app_settings').doc('main').get();
                  if (s.exists && s.data()?.ds160SiteUrl) ds160Url = s.data().ds160SiteUrl;
                } catch (e) {}
                const newId = 'a' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36);
                const link = `${ds160Url}${ds160Url.includes('?') ? '&' : '?'}id=${newId}`;
                vizeEvrakMsg += `\n\n🇺🇸 *DS-160 formu linki* (müşteriye gönderin):\n${link}`;
              } catch (e) {
                console.error('[DS160] link üretilemedi:', e.message);
              }
            }

            await tg(T, 'sendMessage', {
              chat_id: cbChatId,
              text: `✅ *Vize başvurusu oluşturuldu*\n👤 ${cust.name}\n${catLabel}${rec.country ? ` — ${rec.country}` : ''}\n📋 ${typeObj.name} · ${typeObj.price}${typeObj.currency}\n📌 Durum: ${status}\n\n_CRM → Vize Başvuruları'nda görünür._${vizeEvrakMsg}`,
              parse_mode: 'Markdown',
              reply_markup: futureBtn(rec.id, false)
            });
            return res.status(200).send('OK');
          }

          // Takvimde tıklanamayan hücreler
          if (step === 'noop') return res.status(200).send('OK');

          // ⏳ İleri tarih: takvimi aç / ay değiştir
          if (step === 'fd' || step === 'cal') {
            const appId = parts[2];
            await tg(T, 'editMessageReplyMarkup', { chat_id: cbChatId, message_id: cbMsgId, reply_markup: calendarKb(appId, step === 'cal' ? parts[3] : '') });
            return res.status(200).send('OK');
          }
          // Takvimden vazgeç → butonu geri getir
          if (step === 'fdx') {
            const appId = parts[2];
            let has = false; try { const d = await cfg.db.collection('visa_applications').doc(appId).get(); has = !!d.data()?.processDate; } catch (e) {}
            await tg(T, 'editMessageReplyMarkup', { chat_id: cbChatId, message_id: cbMsgId, reply_markup: futureBtn(appId, has) });
            return res.status(200).send('OK');
          }
          // Tarih seçildi → CRM'e yaz
          if (step === 'setd' || step === 'clrd') {
            const appId = parts[2], ymd = step === 'setd' ? parts[3] : '';
            if (step === 'setd' && !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return res.status(200).send('OK');
            const ref = cfg.db.collection('visa_applications').doc(appId);
            const snap = await ref.get();
            if (!snap.exists) { await tg(T, 'sendMessage', { chat_id: cbChatId, text: '❌ Başvuru bulunamadı (CRM\'den silinmiş olabilir).' }); return res.status(200).send('OK'); }
            await ref.set({ processDate: ymd, updatedAt: new Date().toISOString() }, { merge: true });
            await tg(T, 'editMessageReplyMarkup', { chat_id: cbChatId, message_id: cbMsgId, reply_markup: futureBtn(appId, !!ymd) });
            const who = snap.data()?.customerName || '';
            await tg(T, 'sendMessage', { chat_id: cbChatId, parse_mode: 'Markdown',
              text: ymd ? `⏳ *İleri tarihli başvuru*\n👤 ${who}\n📅 Başvuru *${fmtTr(ymd)}* tarihinde yapılacak.\n_Vizeci o güne kadar bu başvuruyu yapmaz._`
                        : `🗑 ${who} — ileri tarih kaldırıldı, başvuru normal sırada (ertesi iş günü) yapılacak.` });
            return res.status(200).send('OK');
          }

          // İptal
          if (step === 'cancel') {
            await tg(T, 'editMessageReplyMarkup', { chat_id: cbChatId, message_id: cbMsgId, reply_markup: { inline_keyboard: [] } });
            return res.status(200).send('OK');
          }
        }
      } catch (e) {
        console.error('[BOT] callback hatası:', e);
      }
      return res.status(200).send('OK');
    }

    const msg = req.body?.message;
    console.log('Webhook received:', msg ? ('chat:' + msg.chat?.id + ' photo:' + (msg.photo ? 'YES' : 'NO') + ' text:' + (msg.text || '-')) : 'NO MESSAGE');
    if (msg && msg.chat) {
      const settingsMsg = (await cfg.db.collection('app_settings').doc('main').get()).data() || {};
      const acc = botAccess(settingsMsg, msg.chat.id);
      const isGroup = msg.chat.type === 'group' || msg.chat.type === 'supergroup';
      const txt = typeof msg.text === 'string' ? msg.text.trim() : '';
      // Grup henüz kayıtlı değilse yalnız /grup çalışır (vize grubunu kaydetmek için)
      const grupBootstrap = isGroup && /^\/grup(?:@\w+)?(?=\s|$)/i.test(txt) && !String(settingsMsg.telegramVizeGrupId || '');
      if (!acc.ok && !grupBootstrap) {
        console.log('[BOT] grup dışı mesaj yok sayıldı:', 'chat:' + msg.chat.id, 'type:' + msg.chat.type, 'user:' + (msg.from?.id || '-'));
        // Özelden yazana bir kez yol göster; yabancı gruplarda sessiz kal
        if (!isGroup && (msg.photo || txt)) await tg(T, 'sendMessage', { chat_id: msg.chat.id, text: denyText() });
        return res.status(200).send('OK');
      }
      // Menü komutlarını bu sohbete kaydet (sürüm başına bir kez; hata akışı bozmaz)
      if (acc.ok) {
        const done = (settingsMsg.botCommands || {})[String(msg.chat.id)];
        if (done !== BOT_COMMANDS_VER) {
          try {
            const r = await tg(T, 'setMyCommands', { commands: BOT_COMMANDS, scope: { type: 'chat', chat_id: msg.chat.id } });
            if (r.ok) await cfg.db.collection('app_settings').doc('main').set({ botCommands: { [String(msg.chat.id)]: BOT_COMMANDS_VER } }, { merge: true });
          } catch (e) { console.warn('[BOT] setMyCommands:', e.message); }
        }
      }
      if (acc.ok && /^\/(yardim|help|start)(@\w+)?$/.test(normTr(txt))) { // normTr: /YARDIM, /Yardım da olur
        await tg(T, 'sendMessage', { chat_id: msg.chat.id, text: HELP_TEXT });
        return res.status(200).send('OK');
      }
    }
    // ===== 🛂 /pasaport Ad Soyad · /turpasaport Tur adı — pasaport görselleri gruba (bkz. pasaport.js) =====
    const ppm = msg && typeof msg.text === 'string' ? msg.text.trim().match(/^\/(pasaport|turpasaport)(?:@\w+)?(?:\s+([\s\S]*))?$/i) : null;
    if (ppm) {
      try {
        const P = require('./pasaport');
        const args = { db: cfg.db, token: T, chatId: msg.chat.id, query: (ppm[2] || '').trim(), replyTo: msg.message_id };
        if (ppm[1].toLowerCase() === 'pasaport') await P.handlePasaport(args); else await P.handleTurPasaport(args);
      } catch (e) {
        console.error('[BOT] /pasaport hatası:', e);
        await tg(T, 'sendMessage', { chat_id: msg.chat.id, text: '❌ Pasaport gönderilemedi: ' + e.message });
      }
      return res.status(200).send('OK');
    }
    // ===== Grup komutları: /grup (vize duyuru grubunu kaydet), /bugun (bugün başvuru yapılacaklar), /atama (atama bekleyenler) =====
    const cmd = msg && typeof msg.text === 'string' ? (msg.text.trim().match(/^\/(grup|atama|bugun|bugün|mailtest|idatayeniden|cikanlar|ozet)(?:@\w+)?(?=\s|$)/i) || [])[1] : ''; // komut adları ASCII; 'bugün' ayrıca yazılı
    if (cmd) {
      const chat = msg.chat || {};
      const isGroup = chat.type === 'group' || chat.type === 'supergroup';
      const setRef = cfg.db.collection('app_settings').doc('main');
      const saved = String((await setRef.get()).data()?.telegramVizeGrupId || '');
      if (!isGroup) { await tg(T, 'sendMessage', { chat_id: chat.id, text: 'ℹ️ Bu komut vize grubunda kullanılır.' }); return res.status(200).send('OK'); }
      if (cmd.toLowerCase() === 'grup') {
        // Duyurular müşteri adı içerir: kayıtlı grup varken başka bir grup kendini kaydedemez (CRM/Firestore'dan silinmeli)
        if (saved && saved !== String(chat.id)) { await tg(T, 'sendMessage', { chat_id: chat.id, text: '⛔ Vize duyuruları başka bir gruba kayıtlı. Değiştirmek için yöneticiye başvurun.' }); return res.status(200).send('OK'); }
        await setRef.set({ telegramVizeGrupId: String(chat.id), telegramVizeGrupAdi: chat.title || '' }, { merge: true });
        await tg(T, 'sendMessage', { chat_id: chat.id, text: '✅ Bu grup vize duyuruları için kaydedildi.\nHafta içi her gün:\n• 09:30 — bugün başvuru yapılacaklar\n• 11:30 ve 17:00 — başvurusu yapılıp "Atama Bekliyor"a geçenler\nBeklemeden yazdırmak için: /bugun · /atama' });
        return res.status(200).send('OK');
      }
      if (saved !== String(chat.id)) { await tg(T, 'sendMessage', { chat_id: chat.id, text: 'ℹ️ Önce bu grubu kaydedin: /grup' }); return res.status(200).send('OK'); }
      try {
        const A = require('./atama');
        if (cmd.toLowerCase() === 'ozet') { const r = await require('./ozet').sendOzet({ db: cfg.db, force: true }); await tg(T, 'sendMessage', { chat_id: chat.id, text: r.ok ? `📊 Haftalık özet maili gönderildi: ${r.to}\n${r.hata} hata · ${r.islem} işlem (son 7 gün)` : `❌ Özet gönderilemedi: ${r.error}` }); }
        else if (cmd.toLowerCase() === 'mailtest') await require('./gelenmail').processInbox({ db: cfg.db, test: true, chatId: chat.id }); // ASCII komut adı
        else if (cmd.toLowerCase() === 'cikanlar') await require('./gelenmail').pasaportListesi({ db: cfg.db, chatId: chat.id, force: true });
        else if (cmd.toLowerCase() === 'idatayeniden') {
          const n = Math.min(60, Math.max(1, parseInt((msg.text.match(/\d+/) || ['40'])[0], 10) || 40));
          await tg(T, 'sendMessage', { chat_id: chat.id, text: `🔁 Son ${n} mail okunuyor, iDATA mailleri yeniden işlenecek…` });
          await require('./gelenmail').processInbox({ db: cfg.db, chatId: chat.id, reprocess: n });
        }
        else if (/^bug/i.test(cmd)) await A.announceTodo({ db: cfg.db, token: T, chatId: chat.id });
        else {
          const n = await A.announceAtama({ db: cfg.db, token: T, chatId: chat.id });
          if (!n) await tg(T, 'sendMessage', { chat_id: chat.id, text: 'ℹ️ Duyurulmamış yeni "Atama Bekliyor" başvuru yok.' });
        }
      } catch (e) {
        console.error('[BOT] /atama hatası:', e);
        await tg(T, 'sendMessage', { chat_id: chat.id, text: '❌ Liste hazırlanamadı: ' + e.message });
      }
      return res.status(200).send('OK');
    }
    // 📅 VFS randevu onayı PDF'i (gruba dosya olarak atılır) — metni okunur, randevu başvuruya işlenir (bkz. vfs.js). Başka PDF'lere sessiz kalınır.
    if (msg && msg.document && /pdf/i.test(String(msg.document.mime_type || '')) && (msg.document.file_size || 0) < 15 * 1024 * 1024) {
      try {
        const b64 = await dlPhoto(T, msg.document.file_id);
        if (!b64) return res.status(200).send('OK');
        const V = require('./vfs');
        const buf = Buffer.from(b64, 'base64');
        const ptext = await V.pdfText(buf);
        const vfs = V.parseVfs(ptext);
        const F = require('./fuarkart');
        if (vfs) {
          const text = await V.handleVfs({ db: cfg.db, vfs });
          await tgMd(T, 'sendMessage', { chat_id: msg.chat.id, text, reply_to_message_id: msg.message_id });
        } else if (require('./ucakrez').isUcak(ptext)) {
          // ✈️ Uçuş rezervasyonu → yolcu(lar) → Vize Evrak; otel ve sigortayla tarih karşılaştırması (bkz. ucakrez.js, seyahatdosya.js)
          const U = require('./ucakrez');
          const json = await U.readFromText(ai, K, ptext);
          const text = json ? await U.handleUcak({ db: cfg.db, vdb: getVizeEvrakDb(), veUpload, json, file: { buf, mime: 'application/pdf' } }) : '';
          if (text) await tgMd(T, 'sendMessage', { chat_id: msg.chat.id, text, reply_to_message_id: msg.message_id });
        } else if (require('./kisibelge').isSigorta(ptext)) {
          // 🩺 Seyahat sağlık sigortası sertifikası → sigortalı(lar) → Vize Evrak "seyahat sağlık sigortası" (bkz. kisibelge.js)
          const text = await require('./kisibelge').handleSigorta({ db: cfg.db, vdb: getVizeEvrakDb(), veUpload, text: ptext, file: { buf, mime: 'application/pdf' } });
          await tgMd(T, 'sendMessage', { chat_id: msg.chat.id, text, reply_to_message_id: msg.message_id });
        } else if (require('./kisibelge').turOfText(ptext)) {
          // 👤 Kişisel e-Devlet belgesi (ikametgâh, SGK dökümü, nüfus kayıt) → TC ile kişi → Vize Evrak (bkz. kisibelge.js)
          const KB = require('./kisibelge');
          const text = await KB.handleKisiBelge({ db: cfg.db, vdb: getVizeEvrakDb(), veUpload, text: ptext, tur: KB.turOfText(ptext), file: { buf, mime: 'application/pdf' }, ai, key: K, genId, placeTr });
          await tgMd(T, 'sendMessage', { chat_id: msg.chat.id, text, reply_to_message_id: msg.message_id });
        } else if (require('./otelrez').isOtel(ptext) && !F.looksLikeFuar(ptext)) {
          // 🏨 Otel rezervasyonu → misafir(ler) → Vize Evrak; ücretsiz iptal son günü; uçuş/sigortayla tarih karşılaştırması
          const O = require('./otelrez');
          const json = await O.readFromText(ai, K, ptext);
          const text = json ? await O.handleOtel({ db: cfg.db, vdb: getVizeEvrakDb(), veUpload, json, file: { buf, mime: 'application/pdf' } }) : '';
          if (text) await tgMd(T, 'sendMessage', { chat_id: msg.chat.id, text, reply_to_message_id: msg.message_id });
        } else if (ptext.replace(/\s+/g, '').length < 40) {
          // Taranmış PDF (içinde metin yok — oda belgesi / sicil gazetesi tarayıcıdan): dosyanın kendisi yapay zekâya gider
          const SB = require('./sirketbelge');
          // Toplu iDATA fişi taraması uzun sürebilir — önce "okunuyor" (sonra aynı mesaj güncellenir)
          const ack = await tg(T, 'sendMessage', { chat_id: msg.chat.id, text: '🤖 Taranmış PDF okunuyor…', reply_to_message_id: msg.message_id });
          const ackId = ack?.result?.message_id;
          const t = await ai(K, [{ role: 'user', content: [
            { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64 } },
            { type: 'text', text: `Bu PDF ne? Sirket belgesi, fuar karti/bileti ya da iDATA teslim fisleri (tek ya da bir sayfada birden cok). Hicbiri degilse SADECE {"type":"none"} yaz.\n\nSIRKET BELGESI ISE:\n${SB.PROMPT}\n\nFUAR KARTI / BILETI ISE:\n${F.PROMPT}\n\niDATA TESLIM FISLERI ISE ("Pasaportunuz bu fiş ile teslim edilecektir", "BAŞVURU TAKİP NO") — BUTUN sayfalardaki HER fisi yaz:\n{"type":"idatafisler","fisler":[{"takipNo":"","firstName":"","lastName":"","passportNo":"","basvuruTarihi":"YYYY-MM-DD","seyahatTarihi":"YYYY-MM-DD","birthDate":"YYYY-MM-DD"}]}\n- takipNo: "BAŞVURU TAKİP NO" yanindaki kod AYNEN (S4103310). lastName "SOYADI", firstName "ADI", passportNo "PASAPORT NO". Tarihler GG/AA/YYYY (ONCE GUN sonra AY) → YYYY-MM-DD. Ucret satirlarini yazma.` },
          ] }], 8000);
          let j = null; try { const m = String(t || '').replace(/```json|```/g, '').match(/\{[\s\S]*\}/); j = m ? JSON.parse(m[0]) : null; } catch { j = null; }
          let text = '';
          if (j && j.type === 'sirket' && j.unvan) {
            if (!TURLER_OK.includes(j.belge)) j.belge = 'oda';
            text = await SB.handleSirketBelge({ db: cfg.db, vdb: getVizeEvrakDb(), json: j, file: { buf, mime: 'application/pdf' }, veUpload, crmStore: storeFileP });
          } else if (j && j.type === 'fuar') {
            text = await F.handleFuarKart({ db: cfg.db, vdb: getVizeEvrakDb(), json: j, file: { buf, mime: 'application/pdf' }, crmUpload: storeFile, veUpload });
          } else if (j && j.type === 'idatafisler' && Array.isArray(j.fisler) && j.fisler.length) {
            // 🧾 Toplu iDATA fişi: her fiş tek fiş fotoğrafı gibi işlenir (idatafis.js); fiş görüntüsü olarak bu PDF saklanır (bir kez yüklenir)
            let url = '';
            try { url = await storeFile(buf, 'application/pdf', 'idatafis_toplu'); } catch (e) { console.warn('[fis toplu] yükleme:', e.message); }
            const IF = require('./idatafis');
            const cache = {
              custs: (await cfg.db.collection('customers').get()).docs.map(d => ({ ...d.data(), _docId: d.id })),
              visas: (await cfg.db.collection('visa_applications').get()).docs.map(d => ({ ...d.data(), _ref: d.ref })),
            };
            const sat = [];
            for (const f of j.fisler.slice(0, 40)) {
              try {
                const r = await IF.handleIdataFis({ db: cfg.db, json: f, b64: '', toStorage: async () => url, cache });
                const ad = titleCaseTr(`${f.firstName || ''} ${f.lastName || ''}`.trim()) || '?';
                const sonuc = r.split('\n').find(l => /^(✅|⚠️)/.test(l)) || '';
                const yakin = /Ad birebir değil/.test(r) ? ' 🔎 ad birebir değil, kontrol edin' : '';
                const geldi = /teslim alabilirsiniz/.test(r) ? ' 🛂 pasaport gelmiş' : '';
                sat.push(sonuc.startsWith('✅') ? `✅ ${String(f.takipNo || '').toUpperCase()} · ${sonuc.replace(/^✅\s*/, '').replace(/ başvurusuna işlendi/, '')}${yakin}${geldi}` : `⚠️ ${String(f.takipNo || '?').toUpperCase()} · ${ad} — ${sonuc.replace(/^⚠️\s*/, '').replace(/ — kaydedilmedi\..*$/, '')}`);
              } catch (e) { sat.push(`⚠️ ${f.takipNo || '?'} — hata: ${String(e.message || e).slice(0, 60)}`); }
            }
            const ok = sat.filter(x => x.startsWith('✅')).length;
            text = `🧾 *Toplu iDATA fişi* — ${j.fisler.length} fiş okundu · ${ok} başvuruya işlendi${ok < j.fisler.length ? ` · ${j.fisler.length - ok} elle girilecek` : ''}\n\n${sat.join('\n')}`;
          }
          if (ackId) {
            if (text) {
              const parts = require('./gelenmail').splitMsg ? require('./gelenmail').splitMsg(text) : [text];
              await tgMd(T, 'editMessageText', { chat_id: msg.chat.id, message_id: ackId, text: parts[0] });
              for (const p of parts.slice(1)) await tgMd(T, 'sendMessage', { chat_id: msg.chat.id, text: p });
            } else await tg(T, 'deleteMessage', { chat_id: msg.chat.id, message_id: ackId });
          } else if (text) await tgMd(T, 'sendMessage', { chat_id: msg.chat.id, text, reply_to_message_id: msg.message_id });
        } else if (require('./sirketbelge').turOfText(ptext)) {
          // 🏢 Şirket belgesi PDF'i (oda faaliyet, vergi levhası…) → firmadaki açık başvuruların Vize Evrak'ına (bkz. sirketbelge.js)
          const SB = require('./sirketbelge');
          const json = await SB.readFromText(ai, K, ptext);
          if (json) {
            if (!TURLER_OK.includes(json.belge)) json.belge = SB.turOfText(ptext);
            const text = await SB.handleSirketBelge({ db: cfg.db, vdb: getVizeEvrakDb(), json, file: { buf, mime: 'application/pdf' }, veUpload, crmStore: storeFileP });
            await tgMd(T, 'sendMessage', { chat_id: msg.chat.id, text, reply_to_message_id: msg.message_id });
          } else await tg(T, 'sendMessage', { chat_id: msg.chat.id, text: '⚠️ Şirket belgesi tanındı ama firma unvanı okunamadı — Vize Evrak\'a elle yükleyin.', reply_to_message_id: msg.message_id });
        } else if (F.looksLikeFuar(ptext)) {
          // 🎪 Fuar katılım kartı PDF'i → başvuruya fuar bilgisi + Vize Evrak'a yükleme (bkz. fuarkart.js)
          const json = await F.readFromText(ai, K, ptext);
          if (json) {
            const text = await F.handleFuarKart({ db: cfg.db, vdb: getVizeEvrakDb(), json, file: { buf, mime: 'application/pdf' }, crmUpload: storeFile, veUpload });
            await tgMd(T, 'sendMessage', { chat_id: msg.chat.id, text, reply_to_message_id: msg.message_id });
          }
        }
      } catch (e) {
        console.error('[BOT] PDF okunamadı:', e);
        // Gruba atılan her PDF VFS belgesi değil (bilet, otel…) — yalnız adı randevu/VFS geçiyorsa hata yazılır
        if (/randevu|vfs|appointment/.test(normTr(msg.document.file_name || ''))) await tg(T, 'sendMessage', { chat_id: msg.chat.id, text: '❌ PDF okunamadı: ' + String(e.message || e).slice(0, 120), reply_to_message_id: msg.message_id });
      }
      return res.status(200).send('OK');
    }
    if (!msg || !msg.photo) return res.status(200).send('OK');

    const chatId = msg.chat.id;
    _chatId = chatId;
    const sender = msg.from?.first_name || '';
    const photo = msg.photo[msg.photo.length - 1];

    // Loading
    const lm = await tg(T, 'sendMessage', {
      chat_id: chatId,
      text: `🤖 Okunuyor... _(${sender})_`,
      parse_mode: 'Markdown',
      reply_to_message_id: msg.message_id
    });
    const lmid = lm.result?.message_id;
    _lmid = lmid;

    // İndir
    const b64 = await dlPhoto(T, photo.file_id);
    if (!b64) {
      await tg(T, 'editMessageText', { chat_id: chatId, message_id: lmid, text: '❌ İndirilemedi.' });
      return res.status(200).send('OK');
    }
    console.log('Photo downloaded, size:', b64.length, 'bytes');

    // Tanı + Oku (tek adımda)
    const { dtype, json } = await detectType(K, b64);
    if (!dtype || !json) {
      await tg(T, 'editMessageText', { chat_id: chatId, message_id: lmid, text: lastAiError ? ('❌ Okunamadı.\nSebep: ' + lastAiError) : '❌ Tanınamadı. Pasaport, kimlik, vize, oturma izni, iDATA fişi, ret mektubu, fuar bileti, uçak/otel rezervasyonu ya da şirket belgesi gönderin.' });
      return res.status(200).send('OK');
    }

    // ✈️ / 🏨 Uçuş ya da otel rezervasyonu ekran görüntüsü — PDF'teki gibi işlenir (bkz. ucakrez.js, otelrez.js)
    if (dtype === 'ucak' || dtype === 'otel') {
      const file = { buf: Buffer.from(b64, 'base64'), mime: 'image/jpeg' };
      const text = dtype === 'ucak'
        ? await require('./ucakrez').handleUcak({ db: cfg.db, vdb: getVizeEvrakDb(), veUpload, json, file })
        : await require('./otelrez').handleOtel({ db: cfg.db, vdb: getVizeEvrakDb(), veUpload, json, file });
      await tgMd(T, 'editMessageText', { chat_id: chatId, message_id: lmid, text: text || `ℹ️ ${dtype === 'ucak' ? 'Uçuş' : 'Otel'} belgesi tanındı ama kişi adı okunamadı — elle yükleyin.` });
      return res.status(200).send('OK');
    }

    // 🏢 Şirket belgesi (fotoğraf): firmadaki açık başvuruların Vize Evrak'ına — bkz. sirketbelge.js
    if (dtype === 'sirket') {
      if (!TURLER_OK.includes(json.belge)) json.belge = 'oda';
      const text = await require('./sirketbelge').handleSirketBelge({ db: cfg.db, vdb: getVizeEvrakDb(), json, file: { buf: Buffer.from(b64, 'base64'), mime: 'image/jpeg' }, veUpload, crmStore: storeFileP });
      await tgMd(T, 'editMessageText', { chat_id: chatId, message_id: lmid, text });
      return res.status(200).send('OK');
    }

    // 🎪 Fuar katılım kartı (fotoğraf): başvuruya fuar bilgisi + Vize Evrak'a yükleme — bkz. fuarkart.js
    if (dtype === 'fuar') {
      const text = await require('./fuarkart').handleFuarKart({ db: cfg.db, vdb: getVizeEvrakDb(), json, file: { buf: Buffer.from(b64, 'base64'), mime: 'image/jpeg' }, crmUpload: storeFile, veUpload });
      await tgMd(T, 'editMessageText', { chat_id: chatId, message_id: lmid, text });
      return res.status(200).send('OK');
    }

    // ❌ Vize ret mektubu: başvuruyu "Reddedildi" yap, gerekçe + sonuç günü yaz — bkz. retmektup.js
    if (dtype === 'ret') {
      const text = await require('./retmektup').handleRetMektup({ db: cfg.db, json, b64, toStorage });
      await tgMd(T, 'editMessageText', { chat_id: chatId, message_id: lmid, text });
      return res.status(200).send('OK');
    }

    // 🧾 iDATA teslim fişi: kişiyi/başvuruyu bul, takip no + fiş görseli yaz, gruba bildir (ücret yazılmaz) — bkz. idatafis.js
    if (dtype === 'idatafis') {
      const text = await require('./idatafis').handleIdataFis({ db: cfg.db, json, b64, toStorage });
      await tgMd(T, 'editMessageText', { chat_id: chatId, message_id: lmid, text });
      return res.status(200).send('OK');
    }

    // Pasaport görseli — Firestore'a yazmadan önce küçültülür (büyük base64 OOM'a yol açıyordu)
    // Kimlik kartı görseli HİÇ saklanmaz (sadece okunur) — küçültme/yükleme yapılmaz
    let finalImg = dtype === 'idcard' ? null : await shrinkImg(b64);

    // ⛔ Tarih kontrolü — hatalı veya süresi dolmuş belge reddet
    const dateErrors = validateDates(json, dtype);
    if (dateErrors.length > 0) {
      const typeLabel = dtype === 'residence' ? '🪪 Oturma izni' : dtype === 'passport' ? '🛂 Pasaport' : dtype === 'schengen' ? '🇪🇺 Schengen' : '🇺🇸 ABD Vize';
      await tg(T, 'editMessageText', {
        chat_id: chatId, message_id: lmid,
        text: `⛔ *TARİH HATASI — KAYDEDİLMEDİ*\n\n${typeLabel}\n👤 ${json.firstName || ''} ${json.lastName || ''}\n\n${dateErrors.map(e => `❌ ${e}`).join('\n')}\n\n💡 Lütfen CRM'den manuel kontrol edin.`,
        parse_mode: 'Markdown'
      });
      return res.status(200).send('OK');
    }

    // Kaydet - önce spesifik sorgu, bulunamazsa fallback
    let custs = [];
    try {
      if (json.passportNo) {
        const snap = await cfg.db.collection('customers').get();
        custs = snap.docs.map(d => ({ ...d.data(), id: d.id, _docId: d.id })).filter(c => {
          try {
            const pList = typeof c.passports === 'string' ? JSON.parse(c.passports) : c.passports;
            if (!Array.isArray(pList)) return false;
            return pList.some(p => p.passportNo === json.passportNo);
          } catch(e) { return false; }
        });
      }
      if (custs.length === 0 && json.tcKimlik) {
        const snap = await cfg.db.collection('customers').where('tcKimlik', '==', json.tcKimlik).get();
        custs = snap.docs.map(d => ({ ...d.data(), id: d.id, _docId: d.id }));
      }
      if (custs.length === 0 && json.firstName && json.lastName) {
        const snap = await cfg.db.collection('customers')
          .where('firstName', '==', json.firstName.toLocaleUpperCase('tr-TR'))
          .where('lastName', '==', json.lastName.toLocaleUpperCase('tr-TR'))
          .get();
        custs = snap.docs.map(d => ({ ...d.data(), id: d.id, _docId: d.id }));
      }
      if (custs.length === 0) {
        const snap = await cfg.db.collection('customers').get();
        custs = snap.docs.map(d => ({ ...d.data(), id: d.id, _docId: d.id }));
      }
    } catch(e) {
      console.error('[BOT] Sorgu hatası:', e);
      const snap = await cfg.db.collection('customers').get();
      custs = snap.docs.map(d => ({ ...d.data(), id: d.id, _docId: d.id }));
    }
    let result = '';
    let info = '';
    let passportCust = null; // pasaport kaydından dönen müşteri (buton için)

    if (dtype === 'idcard') {
      info = fmtID(json);
      const r = await saveIdCard(cfg.db, custs, json);
      result = r.text;
      if (r.custId) passportCust = { id: r.custId, name: r.custName, phone: r.custPhone, email: r.custEmail };
    } else if (dtype === 'passport') {
      info = fmtPP(json);
      const r = await savePassport(cfg.db, custs, json, finalImg);
      result = r.text;
      if (r.custId) passportCust = { id: r.custId, name: r.custName, phone: r.custPhone, email: r.custEmail };
    } else if (dtype === 'residence') {
      info = fmtRes(json);
      result = await saveResidence(cfg.db, custs, json, finalImg || b64);
    } else if (dtype === 'schengen') {
      info = fmtSch(json);
      result = await saveSchengen(cfg.db, custs, json, b64);
    } else {
      info = fmtUsa(json);
      result = await saveUsa(cfg.db, custs, json, b64);
    }

    // Sonuç — pasaportsa "Vize Başvurusu Ekle" butonu ekle (opsiyonel, zorlamaz)
    const editPayload = {
      chat_id: chatId,
      message_id: lmid,
      text: `${info}\n\n${result}`,
      parse_mode: 'Markdown'
    };
    if (passportCust) {
      editPayload.reply_markup = {
        inline_keyboard: [[
          { text: '➕ Vize Başvurusu Ekle', callback_data: `va|cust|${passportCust.id}` },
          { text: '🎫 Tura Ekle', callback_data: `tr|c|${passportCust.id}` }
        ], [
          // Yanlış okunan alanı elle düzeltmek için CRM'de müşteri kartını açar
          { text: '👤 Müşteri kartını aç (düzelt)', url: `https://crm.paydostur.com/?musteri=${encodeURIComponent(passportCust.id)}` }
        ]]
      };
    }
    await tg(T, 'editMessageText', editPayload);

  } catch (e) {
    console.error('Bot hatası:', e);
    // "Okunuyor..." mesajı takılı kalmasın - hata mesajına çevir
    if (_token && _chatId && _lmid) {
      try {
        await tg(_token, 'editMessageText', {
          chat_id: _chatId, message_id: _lmid,
          text: '❌ İşlem sırasında bir hata oluştu. Lütfen fotoğrafı tekrar gönderin.\n\n(Hata: ' + (e.message || 'bilinmeyen').slice(0, 100) + ')'
        });
      } catch {}
    }
  }
  await flushErrors(); // bekleyen hata kayıtları yazılsın
  return res.status(200).send('OK');
});

// ===== CRM'den Vize Evrak linki =====
// CRM'de açılan Schengen başvurusu için Vize Evrak kaydı oluşturur, linki başvuruya (visa_applications.evrakLink) yazar ve döner.
// POST { visaId, tipId } — Authorization: Bearer <Firebase ID token>. Başvuruda link varsa yenisi açılmaz, mevcut döner.
// Yayın: npx firebase-tools deploy --only functions:vizeEvrakLink
const VE_LINK_ALLOWED = [/^https:\/\/crm\.paydostur\.com$/, /^https:\/\/[a-z0-9-]+--paydosv\.netlify\.app$/, /^https:\/\/paydosv\.netlify\.app$/, /^http:\/\/localhost(:\d+)?$/];
const veLinkFor = async ({ db, visaId, tipId, olustur = vizeEvrakBasvuruOlustur }) => {
  if (!visaId || !/^[\w-]{1,80}$/.test(String(visaId))) return { status: 400, error: 'Başvuru belirtilmedi' };
  if (!VE_TIPLER[tipId]) return { status: 400, error: 'Başvuru sahibinin durumu seçilmedi' };
  const ref = db.collection('visa_applications').doc(String(visaId));
  const snap = await ref.get();
  if (!snap.exists) return { status: 404, error: 'Başvuru bulunamadı (önce kaydedin)' };
  const v = snap.data();
  const mevcut = String(v.evrakLink || '').trim();
  if (/^https:\/\/\S+$/.test(mevcut)) return { status: 200, link: mevcut, mevcut: true };
  if ((v.categoryId || v.category || 'schengen') !== 'schengen') return { status: 400, error: 'Vize Evrak linki yalnız Schengen başvurularında oluşturulur' };
  const cust = v.customerId != null ? await getCustomerById(db, v.customerId) : null;
  const tur = v.visaDuration || v.visaType || '';
  const veId = await olustur({
    amacId: trHas(tur, 'turistik') ? 'turistik' : 'ticari', tipId, // /turistik/i "TURİSTİK"i tanımaz
    adSoyad: (cust && cust.name) || v.customerName || '', telefon: (cust && cust.phone) || v.customerPhone || '', email: normEmail((cust && cust.email) || v.customerEmail || ''),
    tcNo: '', not: `CRM — ${tur}`, resitDegil: false, kaynak: 'CRM',
  });
  const link = `https://vize.paydostur.com/#/yukle/${veId}`;
  await ref.set({ evrakLink: link, evrakTip: tipId }, { merge: true });
  const firma = cust && (cust.companyName || cust.company);
  if (firma && olustur === vizeEvrakBasvuruOlustur) await firmaBelgeEkle(db, veId, firma);
  return { status: 200, link };
};
exports.veLinkFor = veLinkFor;
exports.vizeEvrakLink = functions
  .region('europe-west1')
  .runWith({ timeoutSeconds: 60, secrets: ['VIZE_EVRAK_SA'] })
  .https.onRequest(async (req, res) => {
    const origin = req.get('origin') || '';
    if (VE_LINK_ALLOWED.some(re => re.test(origin))) { res.set('Access-Control-Allow-Origin', origin); res.set('Vary', 'Origin'); }
    res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') return res.status(204).send('');
    if (req.method !== 'POST') return res.status(405).json({ error: 'POST gerekli' });
    const h = req.get('authorization') || '';
    const t = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    try { if (!t) throw new Error('jeton yok'); await admin.auth().verifyIdToken(t); } catch { return res.status(401).json({ error: 'Oturum doğrulanamadı — CRM\'e yeniden giriş yapın' }); }
    try {
      const { getFirestore } = require('firebase-admin/firestore');
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      const r = await veLinkFor({ db: getFirestore('paydos'), visaId: body.visaId, tipId: body.tipId });
      return res.status(r.status).json(r.error ? { error: r.error } : { link: r.link, mevcut: !!r.mevcut });
    } catch (e) { console.error('[VİZEEVRAK] link:', e); return res.status(500).json({ error: e.message || 'Link oluşturulamadı' }); }
  });

// Belge linki API (PIN korumalı) — ayrı fonksiyon: npx firebase-tools deploy --only functions:belge
exports.belge = require('./belge').belge;
// Müşteri linki bildirimleri (Web Push) — CRM'deki 📣 Bildirimler ekranı
exports.bildirim = require('./bildirim').bildirim;
exports.bildirimOtomatik = require('./bildirim').bildirimOtomatik; // her gün 10:00 vize/pasaport bitiş hatırlatması
// Vize günlük grup duyuruları (09:30 yapılacaklar, 11:30 + 17:00 atama bekleyenler)
exports.vizeBugunDuyuru = require('./atama').vizeBugunDuyuru;
exports.vizeAtamaDuyuru = require('./atama').vizeAtamaDuyuru;
exports.vizeAtamaDuyuruAksam = require('./atama').vizeAtamaDuyuruAksam;
exports.vizeEvrakMail = require('./evrakmail').vizeEvrakMail; // Atama Bekliyor → evrak maili; randevu → süreli evrak maili (15 dk'da bir)
exports.vizeGelenMail = require('./gelenmail').vizeGelenMail; // vize@ gelen kutusu: iDATA randevu maili → başvuru, müşteri maili → bildirim (15 dk'da bir)
exports.haftalikOzet = require('./ozet').haftalikOzet; // pazartesi 09:10 haftalık sistem özeti maili (hatalar + işlemler)
exports.duyuruGor = require('./duyurugor').duyuruGor; // linkteki duyurunun görülme / tıklanma kaydı
