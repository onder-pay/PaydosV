// ⏱️ Vize sonuç süreleri: randevu (parmak izi/başvuru günü) → sonuç günü, ülke + vize türüne göre istatistik ve yorum.
// Sonuç günü (ilk dolu olan): resultAt (CRM'de Onay/Red'e alındığı an) · idataGeldiAt (iDATA "pasaport geldi" maili)
// · approvedAt (bot vize görselini okuyup onayladığı an). Hiçbiri yoksa süre hesaplanmaz — tahmin edilmez.
import { normalizeTr, titleCaseTr } from './turkish.js';
import { formatDate } from './format.js';

const DAY = 86400000;
const ymd = (x) => { const s = String(x || '').slice(0, 10); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : ''; };
const t = (s) => new Date(s + 'T12:00:00').getTime();
const todayYmd = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

export const visaResultClosed = (v) => /(^|\s)(onay|red)/.test(normalizeTr(v?.status));
export const visaRefused = (v) => /(^|\s)red/.test(normalizeTr(v?.status));
// Eski başvurularda sonuç günü yoksa: müşteri kartına aynı ülkenin vizesinin eklendiği gün (randevudan sonraki 120 gün içinde) — onaylananlar için
let fallback = null;
export const setVisaResultFallback = (fn) => { fallback = fn; };
export const visaResultDate = (v) => ymd(v?.resultAt) || ymd(v?.idataGeldiAt) || ymd(v?.approvedAt) || (fallback && visaResultClosed(v) && !visaRefused(v) ? ymd(fallback(v)) : '');

// Başvurunun süresi (gün) — randevu ve sonuç günü varsa; makul aralık dışı (0–180) sayılmaz
export const visaDays = (v) => {
  const a = ymd(v?.appointmentDate), b = visaResultDate(v);
  if (!a || !b) return null;
  const d = Math.round((t(b) - t(a)) / DAY);
  return d >= 0 && d <= 180 ? d : null;
};

// Grup: ülke + vize türü (ör. "Almanya · Ticari"); tür yoksa yalnız ülke
export const visaGroupKey = (v, countryOf) => {
  const c = (countryOf ? countryOf(v) : v?.country) || '';
  const tp = String(v?.visaDuration || v?.visaType || '').trim();
  return { key: `${normalizeTr(c)}|${normalizeTr(tp)}`, country: c, type: tp };
};

const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };

// Döner: Map(key → { country, type, n, med, min, max, onay, red, recentMed, recentN, prevMed, days[] })
export const visaDurationStats = (visas, countryOf) => {
  const groups = new Map();
  const since = t(todayYmd()) - 90 * DAY;
  (visas || []).forEach(v => {
    const g = visaGroupKey(v, countryOf);
    if (!g.country) return;
    if (!groups.has(g.key)) groups.set(g.key, { country: g.country, type: g.type, days: [], recent: [], prev: [], onay: 0, red: 0 });
    const x = groups.get(g.key);
    if (visaResultClosed(v)) { if (visaRefused(v)) x.red++; else x.onay++; }
    const d = visaDays(v);
    if (d == null) return;
    x.days.push(d);
    (t(visaResultDate(v)) >= since ? x.recent : x.prev).push(d);
  });
  groups.forEach(x => {
    x.n = x.days.length; x.med = median(x.days); x.min = x.n ? Math.min(...x.days) : null; x.max = x.n ? Math.max(...x.days) : null;
    x.recentN = x.recent.length; x.recentMed = median(x.recent); x.prevMed = median(x.prev);
  });
  return groups;
};

const MIN_N = 3; // daha az örnekle "genelde" denmez
const label = (g) => `${titleCaseTr(g.country)}${g.type ? ` ${g.type}` : ''}`;

// Grup için kısa yorum
export const visaGroupComment = (g) => {
  if (!g || g.n < MIN_N) return g && g.n ? `Henüz ${g.n} sonuç var — yorum için en az ${MIN_N} gerekli.` : 'Süresi bilinen sonuç yok.';
  const parts = [`Genelde ${g.med} gün (${g.min}–${g.max})`];
  if (g.recentN >= MIN_N && g.prevMed != null && g.prev.length >= MIN_N) {
    const fark = g.recentMed - g.prevMed;
    parts.push(fark >= 4 ? `son 3 ayda yavaşladı (${g.prevMed} → ${g.recentMed} gün)` : fark <= -4 ? `son 3 ayda hızlandı (${g.prevMed} → ${g.recentMed} gün)` : 'son 3 ayda istikrarlı');
  }
  const kapali = g.onay + g.red;
  if (kapali >= MIN_N) parts.push(`onay oranı %${Math.round((g.onay / kapali) * 100)}${g.red ? ` (${g.red} ret)` : ''}`);
  if (g.max - g.min >= 20) parts.push('süre çok değişken — müşteriye kesin gün verme');
  return parts.join(' · ');
};

// Tek başvuru için yorum: { text, tone: 'ok'|'warn'|'info' } ya da null
export const visaTimingNote = (v, stats, countryOf) => {
  const a = ymd(v?.appointmentDate);
  if (!a) return null;
  const g = stats?.get(visaGroupKey(v, countryOf).key);
  const enough = g && g.n >= MIN_N;
  const ad = g ? label(g) : '';
  const d = visaDays(v);
  if (d != null) {
    let cmp = '';
    if (enough) { const f = d - g.med; cmp = Math.abs(f) <= 2 ? ` · ${ad} için normal (genelde ${g.med} gün)` : f > 0 ? ` · ${ad} ortalamasından ${f} gün uzun (genelde ${g.med})` : ` · ${ad} ortalamasından ${-f} gün kısa (genelde ${g.med})`; }
    return { text: `⏱️ ${d} gün sürdü — randevu ${formatDate(a)} → sonuç ${formatDate(visaResultDate(v))}${cmp}`, tone: enough && d - g.med > 5 ? 'warn' : 'ok' };
  }
  if (visaResultClosed(v)) return { text: `⏱️ Sonuç günü kayıtlı değil — süre hesaplanamadı (randevu ${formatDate(a)})`, tone: 'info' };
  const gecen = Math.round((t(todayYmd()) - t(a)) / DAY);
  if (gecen < 0) return enough ? { text: `📅 Randevu ${formatDate(a)} · ${ad} için sonuç genelde ${g.med} gün sonra (~${formatDate(new Date(t(a) + g.med * DAY).toISOString())})`, tone: 'info' } : null;
  if (!enough) return { text: `⏳ Randevudan beri ${gecen} gün${g && g.n ? ` · ${ad} için ${g.n} sonuç var, ortalama için az` : ''}`, tone: 'info' };
  const beklenen = formatDate(new Date(t(a) + g.med * DAY).toISOString());
  if (gecen > g.max) return { text: `⚠️ Randevudan beri ${gecen} gün — ${ad} için şimdiye kadarki en uzun süre ${g.max} gün. Takip edin (iDATA/konsolosluk).`, tone: 'warn' };
  if (gecen > g.med) return { text: `⏳ Randevudan beri ${gecen} gün — ${ad} genelde ${g.med} gün (en uzun ${g.max}). Sonuç her an gelebilir.`, tone: 'info' };
  return { text: `⏳ Randevudan beri ${gecen} gün — ${ad} genelde ${g.med} gün, sonuç ~${beklenen} civarı beklenir.`, tone: 'info' };
};
