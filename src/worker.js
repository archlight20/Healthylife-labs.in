/*
 * HealthyLife labs.in booking API on Cloudflare Workers (the live site's backend).
 * The website itself is served from static files (see wrangler.jsonc); only /api/* reaches this code.
 *
 *   GET  /api/config                 public settings for the pages
 *   POST /api/bookings               books (pay at collection): checks, prices from the catalogue, saves to D1, emails
 *   POST /api/bookings/:id/cancel    cancels with booking ID + the mobile number it was booked with, emails
 *   POST /api/callback               "Get a call back" request from the home page: saved and emailed to the lab
 *
 * Same rules, prices and emails as server/server.js (the Node version for running on a computer); keep the two in step.
 * Storage: D1 database (binding DB, tables in migrations/). Email: Gmail SMTP through worker-mailer.
 * Settings: "vars" in wrangler.jsonc; the Gmail App Password is the secret SMTP_PASS (npx wrangler secret put SMTP_PASS).
 */
import { WorkerMailer } from 'worker-mailer';

/* ---------------- Settings ---------------- */
const cfgOf = env => {
  const v = (k, d = '') => String(env[k] == null ? d : env[k]).trim();
  return {
    brand: v('BRAND_NAME', 'HealthyLife labs.in'),
    mailTo: v('BOOKINGS_EMAIL_TO', 'healthylifepathlabs@gmail.com'),   // the lab's inbox gets every booking (comma-separate several)
    mailName: v('MAIL_NAME', 'HealthyLife Labs'),
    contactPhone: v('CONTACT_PHONE', '+91 72497 03817'),
    contactEmail: v('CONTACT_EMAIL', 'healthylifepathlabs@gmail.com'),
    smtp: {
      host: v('SMTP_HOST', 'smtp.gmail.com'),
      port: Number(v('SMTP_PORT', '465')) || 465,
      secure: v('SMTP_SECURE', 'true') !== 'false',
      user: v('SMTP_USER'),
      pass: v('SMTP_PASS')
    },
    bookingsPerHour: Math.max(1, Number(v('BOOKINGS_PER_HOUR', '10')) || 10)
  };
};
const smtpReady = c => !!(c.smtp.host && c.smtp.user && c.smtp.pass);

// Booking discount. Keep in step with DISCOUNT_PCT in book.html and DISCOUNT_PERCENT in server/server.js
const DISCOUNT_PERCENT = 30;
// Must match book.html
const SLOTS = ['06:30', '07:30', '08:30', '09:30', '10:30', '12:00', '15:00', '17:00'];
// Reasons offered on the booking page. Keep in step with CANCEL_REASONS in book.html
const CANCEL_REASONS = [
  "I can't make it at this time",
  'I booked by mistake',
  'I chose the wrong test',
  'My doctor advised otherwise',
  "I'm getting the test done elsewhere",
  'Other reason'
];
const CALLBACK_KINDS = { booking: 'New booking', support: 'Support query' };
const CALLBACKS_PER_HOUR = 5;               // per visitor
const CALLBACK_REPEAT = 30 * 60e3;          // the same number asking again within 30 minutes is not emailed twice
const MISS_LIMIT = 8, MISS_WINDOW = 15 * 60e3;

/* ---------------- Catalogue (single source of truth for prices) ----------------
   Read from the site's own assets/data/tests.js, the file the pages use, so prices can never differ. */
let cataloguePromise = null;
function getCatalogue(env) {
  if (!cataloguePromise) {
    cataloguePromise = (async () => {
      const res = await env.ASSETS.fetch(new Request('https://assets.local/assets/data/tests.js'));
      if (!res.ok) throw new Error('catalogue ' + res.status);
      const src = await res.text();
      const start = src.indexOf('[', src.indexOf('HL_TESTS='));
      const end = src.lastIndexOf(']');
      const list = JSON.parse(src.slice(start, end + 1)).map((t, id) => ({ id, name: t[0], price: t[1] }));
      // duplicate entries kept only for old carts and links: their number -> the test that replaced them
      const m = src.match(/HL_TESTS_MOVED\s*=\s*(\{[^}]*\})/);
      const moved = m ? JSON.parse(m[1]) : {};
      return { list, moved };
    })().catch(e => { cataloguePromise = null; throw e; });
  }
  return cataloguePromise;
}

/* ---------------- Small helpers ---------------- */
const slotTime = (day, slot) => Date.parse(`${day}T${slot}:00+05:30`); // India time
const slotLabel = s => {
  const [h, m] = s.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h >= 12 ? 'pm' : 'am'}`;
};
const dayLabel = d => new Date(`${d}T12:00:00+05:30`).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
const inr = n => '₹' + Math.round(n).toLocaleString('en-IN');
const istTime = iso => new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' }) + ' IST';
const issuedAt = () => istTime(new Date().toISOString());
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const randHex = bytes => [...crypto.getRandomValues(new Uint8Array(bytes))].map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
const ago = ms => new Date(Date.now() - ms).toISOString();
const b64utf8 = s => { let bin = ''; for (const b of new TextEncoder().encode(s)) bin += String.fromCharCode(b); return btoa(bin); };
async function ipHash(request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('healthylife:' + ip));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
const json = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
});
async function readJson(request) {
  if (Number(request.headers.get('content-length') || 0) > 50 * 1024) return { error: json(413, { error: 'bad_request', message: 'Request too large.' }) };
  const text = await request.text();
  if (text.length > 50 * 1024) return { error: json(413, { error: 'bad_request', message: 'Request too large.' }) };
  try { const body = text ? JSON.parse(text) : {}; return { body: body && typeof body === 'object' ? body : {} }; } catch (e) { return { error: json(400, { error: 'bad_request', message: 'Bad request.' }) }; }
}
const whereLine = b => `${b.addr.line}${b.addr.land ? ', near ' + b.addr.land : ''} — ${b.addr.pin}`;

/* ---------------- Validation ---------------- */
function validateOrder(body, cat) {
  const errs = [];
  const moved = id => (cat.moved[id] != null ? cat.moved[id] : id);
  const ids = Array.isArray(body.tests) ? [...new Set(body.tests.map(Number).map(moved))] : [];
  if (!ids.length || ids.length > 50 || ids.some(i => !Number.isInteger(i) || !cat.list[i])) errs.push('tests');
  const p = body.patient && typeof body.patient === 'object' ? body.patient : {};
  const oneLine = v => String(v || '').replace(/\s+/g, ' ').trim();   // no line breaks or tabs in names and addresses
  const name = oneLine(p.name);
  const age = String(p.age || '').trim();
  const phone = String(p.phone || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
  const email = String(p.email || '').trim();
  if (name.length < 2 || name.length > 80) errs.push('name');
  if (!/^\d{1,3}$/.test(age) || +age > 120) errs.push('age');
  if (!['Female', 'Male', 'Other'].includes(p.gender)) errs.push('gender');
  if (!/^[6-9]\d{9}$/.test(phone)) errs.push('phone');
  if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) errs.push('email');
  // optional height (cm) and weight (kg): empty, or a number with at most one decimal inside the range
  const measure = v => String(v == null ? '' : v).trim().replace(',', '.').replace(/\.$/, '');
  const height = measure(p.height);
  const weight = measure(p.weight);
  const inRange = (v, min, max) => !v || (/^\d{1,3}(\.\d)?$/.test(v) && +v >= min && +v <= max);
  if (!inRange(height, 30, 250)) errs.push('height');
  if (!inRange(weight, 1, 300)) errs.push('weight');
  const mode = body.mode === 'lab' ? 'lab' : body.mode === 'home' ? 'home' : null;
  if (!mode) errs.push('mode');
  const a = body.addr && typeof body.addr === 'object' ? body.addr : {};
  const addr = { line: oneLine(a.line).slice(0, 300), pin: String(a.pin || '').trim(), land: oneLine(a.land).slice(0, 120) };
  if (mode === 'home' && (addr.line.length < 6 || !/^[1-9]\d{5}$/.test(addr.pin))) errs.push('addr');
  const day = String(body.day || '');
  const slot = String(body.slot || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !SLOTS.includes(slot)) errs.push('slot');
  else {
    const t = slotTime(day, slot);
    if (!(t - Date.now() > 60 * 60e3) || t - Date.now() > 9 * 86400e3) errs.push('slot');
  }
  if (errs.length) return { errs };
  const tests = ids.map(i => ({ id: i, name: cat.list[i].name, price: cat.list[i].price }));
  const subtotal = tests.reduce((s, t) => s + t.price, 0);
  const discount = Math.round(subtotal * DISCOUNT_PERCENT / 100);
  return {
    order: {
      tests, subtotal, discountPercent: DISCOUNT_PERCENT, discount, total: subtotal - discount,
      patient: { name, age, gender: p.gender, phone, email, ...(height ? { height } : {}), ...(weight ? { weight } : {}) },
      mode, addr: mode === 'home' ? addr : null, day, slot
    }
  };
}

/* ---------------- Email ---------------- */
const isPaid = b => b.status === 'paid';
const totalLabel = b => isPaid(b) ? 'Total paid' : 'Payable at collection';
const HEAD = `<div style="background:#B85C38;padding:22px 28px;color:#FFFFFF">
      <div style="font-size:22px;font-weight:800;letter-spacing:-.3px">HealthyLife <span style="color:#FFE2D3">Labs</span></div>
      <div style="font-size:13px;opacity:.9;margin-top:2px">Jahan har boond kuch kehti hai.</div>
    </div>`;
const rowHtml = ([k, v]) => `<tr><td style="padding:9px 14px 9px 0;color:#6B625C;white-space:nowrap;vertical-align:top;border-bottom:1px solid #F1E9E3">${esc(k)}</td><td style="padding:9px 0;color:#24201D;font-weight:600;border-bottom:1px solid #F1E9E3">${esc(v)}</td></tr>`;
const shell = (c, body, foot) => `<!doctype html><html><body style="margin:0;padding:0;background:#F6F1EC">
<div style="background:#F6F1EC;padding:28px 12px;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
  <div style="max-width:580px;margin:0 auto;background:#FFFFFF;border-radius:18px;overflow:hidden;border:1px solid #ECE4DE">
    ${HEAD}
    <div style="padding:28px">${body}</div>
    <div style="padding:16px 28px;background:#FAF6F2;border-top:1px solid #ECE4DE;font-size:12px;color:#8E8277;line-height:1.6">
      ${foot}<br>
      Issued ${esc(issuedAt())} &middot; ${esc(c.mailName)} &middot; ${esc(c.smtp.user || c.contactEmail)}
    </div>
  </div>
</div></body></html>`;

function bookingRows(b, forTeam) {
  return [
    ['Patient', `${b.patient.name}, ${b.patient.age} yrs, ${b.patient.gender}`],
    ...(b.patient.height ? [['Height', `${b.patient.height} cm`]] : []),
    ...(b.patient.weight ? [['Weight', `${b.patient.weight} kg`]] : []),
    ['Date', dayLabel(b.day)],
    ['Time', slotLabel(b.slot)],
    ['Collection', b.mode === 'home' ? 'Home collection' : 'Lab visit'],
    ...(b.mode === 'home' ? [['Address', whereLine(b)]] : []),
    ['Mobile', b.patient.phone],
    ...(forTeam ? [['Email', b.patient.email || '—']] : []),
    ['Payment', isPaid(b) ? `${inr(b.total)} paid online` : `${inr(b.total)} payable at collection`]
  ];
}
// One template for both emails. The customer copy is their appointment proof.
function emailHtml(c, b, forTeam) {
  const title = forTeam ? (isPaid(b) ? 'New paid booking' : 'New booking') : 'Appointment confirmed';
  const intro = forTeam
    ? (isPaid(b) ? 'Payment has been verified for this booking.' : 'Payment is to be collected at sample collection.')
    : `Dear ${b.patient.name}, your appointment with ${c.mailName} is confirmed. Please keep this email as your appointment proof and show the booking ID at sample collection.`;
  const tests = b.tests.map(t => `<tr><td style="padding:8px 14px 8px 0;color:#24201D">${esc(t.name)}</td><td style="padding:8px 0;text-align:right;color:#6B625C;white-space:nowrap">${inr(t.price)}</td></tr>`).join('');
  const wa = c.contactPhone.replace(/\D/g, '');
  return shell(c, `
      ${forTeam ? '' : '<div style="display:inline-block;background:#E6F1EB;color:#1E5B4A;font-weight:700;font-size:13px;padding:6px 12px;border-radius:99px">&#10003; Appointment confirmed</div>'}
      <h1 style="margin:14px 0 8px;font-size:24px;line-height:1.25;color:#24201D">${esc(title)}</h1>
      <p style="margin:0 0 20px;color:#4D443E;font-size:15px;line-height:1.55">${esc(intro)}</p>
      <div style="border:2px dashed #E9C9B8;border-radius:14px;padding:16px 18px;text-align:center;background:#FFF8F4">
        <div style="font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#93452A;font-weight:700">Booking ID</div>
        <div style="font-size:28px;font-weight:800;letter-spacing:1px;color:#24201D;margin-top:4px;font-family:Consolas,'Courier New',monospace">${esc(b.id)}</div>
        <div style="font-size:13px;color:#6B625C;margin-top:4px">${esc(dayLabel(b.day))} &middot; ${esc(slotLabel(b.slot))}</div>
      </div>
      <table role="presentation" style="width:100%;border-collapse:collapse;font-size:14.5px;margin-top:18px">${bookingRows(b, forTeam).map(rowHtml).join('')}</table>
      <div style="margin:24px 0 6px;font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#6B625C;font-weight:700">Tests</div>
      <table role="presentation" style="width:100%;border-collapse:collapse;font-size:14.5px">${tests}
        ${b.discount ? `<tr><td style="padding:10px 14px 0 0;border-top:1px solid #ECE4DE;color:#6B625C">Price</td><td style="padding:10px 0 0;border-top:1px solid #ECE4DE;text-align:right;color:#6B625C">${inr(b.subtotal)}</td></tr>
        <tr><td style="padding:4px 14px 6px 0;color:#1F6E52;font-weight:600">${b.discountPercent}% off</td><td style="padding:4px 0 6px;text-align:right;color:#1F6E52;font-weight:600">&minus;${inr(b.discount)}</td></tr>` : ''}
        <tr><td style="padding:10px 14px 0 0;border-top:1px solid #ECE4DE;font-weight:800;font-size:16px;color:#24201D">${totalLabel(b)}</td><td style="padding:10px 0 0;border-top:1px solid #ECE4DE;text-align:right;font-weight:800;font-size:16px;color:#24201D">${inr(b.total)}</td></tr>
      </table>
      ${forTeam ? '' : `<div style="margin-top:22px;background:#F6F1EC;border-radius:12px;padding:14px 16px;font-size:14px;color:#4D443E;line-height:1.55">
        <b style="color:#24201D">Before your appointment</b><br>
        Some tests need 8&ndash;12 hours of fasting; water is fine. Keep this email and a photo ID handy.
        ${b.mode === 'home' ? 'Our phlebotomist will visit the address above at your slot.' : 'Please reach the lab a few minutes before your slot.'}
      </div>
      <p style="margin:20px 0 0;font-size:14px;color:#4D443E;line-height:1.6">Questions or need to reschedule? WhatsApp or call us on <a href="https://wa.me/${wa}" style="color:#B85C38;font-weight:700;text-decoration:none">${esc(c.contactPhone)}</a>, or reply to this email.</p>`}`,
    forTeam ? 'Sent automatically by the booking website.' : 'This email is your appointment confirmation. A calendar invite is attached.');
}
function emailText(c, b, forTeam) {
  const title = forTeam ? (isPaid(b) ? 'New paid booking' : 'New booking') : `Appointment confirmed — ${c.mailName}`;
  return [
    title, '',
    forTeam ? '' : `Dear ${b.patient.name}, your appointment is confirmed. Keep this email as your appointment proof and show the booking ID at sample collection.`,
    '', `Booking ID: ${b.id}`,
    ...bookingRows(b, forTeam).map(([k, v]) => `${k}: ${v}`),
    '', 'Tests:', ...b.tests.map(t => `- ${t.name}: ${inr(t.price)}`),
    ...(b.discount ? [`Price: ${inr(b.subtotal)}`, `${b.discountPercent}% off: -${inr(b.discount)}`] : []),
    `${totalLabel(b)}: ${inr(b.total)}`,
    ...(forTeam ? [] : ['', 'Some tests need 8-12 hours of fasting; water is fine.', `Questions? WhatsApp or call ${c.contactPhone}, or reply to this email.`]),
    '', `Issued ${issuedAt()}`
  ].join('\n');
}
// Calendar invite (.ics) so the appointment lands in the customer's calendar
function icsFor(c, b) {
  const start = new Date(slotTime(b.day, b.slot));
  const end = new Date(start.getTime() + 30 * 60 * 1000);
  const f = d => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const t = s => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
  const enc = new TextEncoder();
  // lines longer than 75 bytes are folded (RFC 5545), counting bytes so ₹ and — never overflow or get split
  const fold = line => {
    const out = []; let cur = '', bytes = 0;
    for (const ch of line) {
      const n = enc.encode(ch).length;
      if (bytes + n > (out.length ? 74 : 75)) { out.push(cur); cur = ''; bytes = 0; }
      cur += ch; bytes += n;
    }
    out.push(cur);
    return out.join('\r\n ');
  };
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//HealthyLife Labs//Booking//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${b.id}@healthylifelabs`,
    `DTSTAMP:${f(new Date())}`,
    `DTSTART:${f(start)}`,
    `DTEND:${f(end)}`,
    `SUMMARY:${t(`Sample collection — ${c.mailName} (${b.id})`)}`,
    `LOCATION:${t(b.mode === 'home' ? whereLine(b) : c.mailName + ' lab')}`,
    `DESCRIPTION:${t(`Booking ID ${b.id}\nTests: ${b.tests.map(x => x.name).join(', ')}\n${totalLabel(b)}: ${inr(b.total)}\nQuestions: ${c.contactPhone}`)}`,
    'BEGIN:VALARM', 'TRIGGER:-PT2H', 'ACTION:DISPLAY', `DESCRIPTION:${t('Sample collection in 2 hours')}`, 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR', ''
  ].map(fold).join('\r\n');
}

function cancelRows(b, forTeam) {
  const x = b.cancelled;
  return [
    ['Patient', `${b.patient.name}, ${b.patient.age} yrs, ${b.patient.gender}`],
    ['Was booked for', `${dayLabel(b.day)}, ${slotLabel(b.slot)}`],
    ['Collection', b.mode === 'home' ? `Home collection: ${whereLine(b)}` : 'Lab visit'],
    ['Mobile', b.patient.phone],
    ...(forTeam ? [['Email', b.patient.email || '—']] : []),
    ['Tests', b.tests.map(t => t.name).join(', ')],
    ['Total', `${inr(b.total)} ${x.was === 'paid' ? '(paid online)' : '(was payable at collection)'}`],
    ['Reason', x.reason],
    ...(x.note ? [['Details', x.note]] : []),
    ['Cancelled', istTime(x.at)]
  ];
}
function cancelIntro(c, b, forTeam) {
  const paid = b.cancelled.was === 'paid';
  return forTeam
    ? `${b.patient.name} cancelled this booking on the website.${paid ? ` It was paid online (${inr(b.total)}): please arrange the refund.` : ''}`
    : `Dear ${b.patient.name}, your booking with ${c.mailName} has been cancelled as you asked.${paid ? ` You paid ${inr(b.total)} online: we will contact you about your refund.` : ' Nothing is payable.'}`;
}
function cancelEmailHtml(c, b, forTeam) {
  const wa = c.contactPhone.replace(/\D/g, '');
  return shell(c, `
      <div style="display:inline-block;background:#F8E5E3;color:#8E2F28;font-weight:700;font-size:13px;padding:6px 12px;border-radius:99px">&#10005; Booking cancelled</div>
      <h1 style="margin:14px 0 8px;font-size:24px;line-height:1.25;color:#24201D">${forTeam ? 'Booking cancelled' : 'Your booking is cancelled'}</h1>
      <p style="margin:0 0 20px;color:#4D443E;font-size:15px;line-height:1.55">${esc(cancelIntro(c, b, forTeam))}</p>
      <div style="border:2px dashed #E9C9B8;border-radius:14px;padding:16px 18px;text-align:center;background:#FFF8F4">
        <div style="font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#93452A;font-weight:700">Booking ID</div>
        <div style="font-size:28px;font-weight:800;letter-spacing:1px;color:#24201D;margin-top:4px;font-family:Consolas,'Courier New',monospace;text-decoration:line-through">${esc(b.id)}</div>
        <div style="font-size:13px;color:#6B625C;margin-top:4px">Was ${esc(dayLabel(b.day))} &middot; ${esc(slotLabel(b.slot))}</div>
      </div>
      <table role="presentation" style="width:100%;border-collapse:collapse;font-size:14.5px;margin-top:18px">${cancelRows(b, forTeam).map(rowHtml).join('')}</table>
      ${forTeam ? '' : `<p style="margin:20px 0 0;font-size:14px;color:#4D443E;line-height:1.6">Cancelled by mistake, or need a new time? Book again on our website, or WhatsApp or call us on <a href="https://wa.me/${wa}" style="color:#B85C38;font-weight:700;text-decoration:none">${esc(c.contactPhone)}</a>.</p>`}`,
    forTeam ? 'Sent automatically by the booking website.' : 'If you added this appointment to your calendar, you can remove it.');
}
function cancelEmailText(c, b, forTeam) {
  return [
    forTeam ? 'Booking cancelled' : `Booking cancelled — ${c.mailName}`, '',
    cancelIntro(c, b, forTeam), '',
    `Booking ID: ${b.id}`,
    ...cancelRows(b, forTeam).map(([k, v]) => `${k}: ${v}`),
    ...(forTeam ? [] : ['', `Cancelled by mistake, or need a new time? Book again on our website, or WhatsApp or call ${c.contactPhone}.`]),
    '', `Issued ${issuedAt()}`
  ].join('\n');
}
function callbackEmail(c, cb) {
  const rows = [
    ['About', CALLBACK_KINDS[cb.kind]],
    ['Name', cb.name || '— (not given)'],
    ['Mobile', '+91 ' + cb.phone.slice(0, 5) + ' ' + cb.phone.slice(5)],
    ['Asked at', istTime(cb.at)]
  ];
  const text = ['Call back request — please phone this person.', '', ...rows.map(([k, v]) => `${k}: ${v}`), '', `Sent from the "Get a call back" form on ${c.brand}.`].join('\n');
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#253858;max-width:520px">
  <h2 style="margin:0 0 6px;font-size:20px">Call back request</h2>
  <p style="margin:0 0 16px;color:#5F6A6F">Please phone this person.</p>
  <table style="border-collapse:collapse;width:100%;font-size:15px">${rows.map(([k, v]) => `<tr><td style="padding:8px 12px 8px 0;color:#5F6A6F;white-space:nowrap;vertical-align:top">${esc(k)}</td><td style="padding:8px 0;font-weight:600">${k === 'Mobile' ? `<a href="tel:+91${esc(cb.phone)}" style="color:#007076">${esc(v)}</a>` : esc(v)}</td></tr>`).join('')}</table>
  <p style="margin:18px 0 0;font-size:13px;color:#5F6A6F">Sent from the "Get a call back" form on ${esc(c.brand)}.</p>
</div>`;
  return { text, html };
}

/* Sends several emails over one SMTP connection. Each is tried on its own, so one failing never stops
   the others. Returns the keys of the emails that really left, for example ['team', 'customer'].
   Without SMTP_PASS nothing is sent (the pages then ask the visitor to send the details on WhatsApp). */
async function sendMails(c, list) {
  const sent = [];
  if (!list.length) return sent;
  if (!smtpReady(c)) { console.warn('[mail] SMTP_PASS is not set: emails not sent'); return sent; }
  let mailer;
  try {
    mailer = await WorkerMailer.connect({
      host: c.smtp.host, port: c.smtp.port, secure: c.smtp.secure, startTls: !c.smtp.secure,
      credentials: { username: c.smtp.user, password: c.smtp.pass },
      authType: ['plain', 'login'],
      socketTimeoutMs: 15000, responseTimeoutMs: 15000
    });
  } catch (e) {
    console.error('[mail] could not connect or log in to', c.smtp.host, e && e.message ? e.message : e);
    return sent;
  }
  const from = { name: c.mailName, email: c.smtp.user };
  for (const [key, msg] of list) {
    try { await mailer.send({ from, ...msg }); sent.push(key); }
    catch (e) { console.error(`[mail] ${key} email failed:`, e && e.message ? e.message : e); }
  }
  try { await mailer.close(); } catch (e) { /* connection already gone */ }
  return sent;
}
const teamTo = c => c.mailTo.split(',').map(s => s.trim()).filter(Boolean);

function bookingMails(c, b) {
  const slot = `${dayLabel(b.day)}, ${slotLabel(b.slot)}`;
  const list = [];
  if (teamTo(c).length) list.push(['team', {
    to: teamTo(c), ...(b.patient.email ? { reply: b.patient.email } : {}),
    subject: `New booking ${b.id} — ${b.patient.name}, ${slot}`,
    text: emailText(c, b, true), html: emailHtml(c, b, true)
  }]);
  if (b.patient.email) list.push(['customer', {
    to: { name: b.patient.name, email: b.patient.email }, ...(teamTo(c).length ? { reply: teamTo(c)[0] } : {}),
    subject: `Appointment confirmed — ${b.id} · ${slot} | ${c.mailName}`,
    text: emailText(c, b, false), html: emailHtml(c, b, false),
    attachments: [{ filename: `appointment-${b.id}.ics`, content: b64utf8(icsFor(c, b)), mimeType: 'text/calendar; charset=utf-8; method=PUBLISH' }]
  }]);
  return list;
}
function cancelMails(c, b) {
  const slot = `${dayLabel(b.day)}, ${slotLabel(b.slot)}`;
  const list = [];
  if (teamTo(c).length) list.push(['team', {
    to: teamTo(c), ...(b.patient.email ? { reply: b.patient.email } : {}),
    subject: `Booking cancelled ${b.id} — ${b.patient.name}, ${slot}`,
    text: cancelEmailText(c, b, true), html: cancelEmailHtml(c, b, true)
  }]);
  if (b.patient.email) list.push(['customer', {
    to: { name: b.patient.name, email: b.patient.email }, ...(teamTo(c).length ? { reply: teamTo(c)[0] } : {}),
    subject: `Booking cancelled — ${b.id} · ${slot} | ${c.mailName}`,
    text: cancelEmailText(c, b, false), html: cancelEmailHtml(c, b, false)
  }]);
  return list;
}

/* ---------------- Routes ---------------- */
async function createBooking(request, env, c) {
  const { body, error } = await readJson(request);
  if (error) return error;
  const v = validateOrder(body, await getCatalogue(env));
  if (v.errs) return json(400, { error: 'invalid', fields: v.errs, message: 'Some booking details are missing or invalid.' });
  const ip = await ipHash(request);
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM bookings WHERE ip_hash = ? AND created_at > ?').bind(ip, ago(60 * 60e3)).first('n');
  if (recent >= c.bookingsPerHour) {
    return json(429, { error: 'too_many', message: `Several bookings have been made from this connection in the last hour. Please try again later, or WhatsApp or call us on ${c.contactPhone}.` });
  }
  const o = v.order;
  const bk = { createdAt: new Date().toISOString(), status: 'confirmed', ...o, payment: { method: 'pay_at_collection' } };
  // saved before any email, so a booking is never lost; a clash of random IDs just tries a new one
  for (let tries = 0; ; tries++) {
    bk.id = 'HL-' + o.day.replace(/-/g, '').slice(2) + '-' + randHex(3);
    try {
      await env.DB.prepare(`INSERT INTO bookings (id, created_at, status, day, slot, mode, patient_name, patient_phone, patient_email, tests, address, total, data, ip_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(bk.id, bk.createdAt, bk.status, o.day, o.slot, o.mode, o.patient.name, o.patient.phone, o.patient.email || null,
          o.tests.map(t => t.name).join(', '), o.mode === 'home' ? whereLine(bk) : null, o.total, JSON.stringify(bk), ip)
        .run();
      break;
    } catch (e) {
      if (tries < 4 && /UNIQUE|constraint/i.test(String(e && e.message))) continue;
      throw e;
    }
  }
  const emailed = await sendMails(c, bookingMails(c, bk));
  await env.DB.prepare('UPDATE bookings SET emailed = ? WHERE id = ?').bind(JSON.stringify(emailed), bk.id).run();
  return json(200, {
    ok: true,
    booking: {
      id: bk.id, status: bk.status, total: bk.total, tests: bk.tests.map(t => ({ name: t.name, price: t.price })),
      patient: { name: bk.patient.name, email: bk.patient.email }, mode: bk.mode, day: bk.day, slot: bk.slot, emailed
    }
  });
}

// Cancel: needs the booking ID and the mobile number it was booked with, plus a reason.
// Emails the lab and the patient once; asking again for a cancelled booking changes nothing.
async function cancelBooking(request, env, c, rawId) {
  const ip = await ipHash(request);
  const misses = await env.DB.prepare('SELECT COUNT(*) AS n FROM cancel_misses WHERE ip_hash = ? AND at > ?').bind(ip, ago(MISS_WINDOW)).first('n');
  if (misses >= MISS_LIMIT) {
    return json(429, { error: 'too_many', message: `Too many tries. Please wait 15 minutes, or WhatsApp or call us on ${c.contactPhone}.` });
  }
  const { body, error } = await readJson(request);
  if (error) return error;
  let id = '';
  try { id = decodeURIComponent(rawId).toUpperCase(); } catch (e) { id = ''; }
  const phone = String(body.phone || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
  const reason = String(body.reason || '');
  const note = String(body.note || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const errs = [];
  if (!/^HL-[0-9A-Z-]{4,30}$/.test(id)) errs.push('id');
  if (!/^[6-9]\d{9}$/.test(phone)) errs.push('phone');
  if (!CANCEL_REASONS.includes(reason)) errs.push('reason');
  else if (reason === 'Other reason' && note.length < 3) errs.push('note');
  if (errs.length) return json(400, { error: 'invalid', fields: errs, message: 'Please choose a reason and enter the mobile number you booked with.' });

  const row = await env.DB.prepare('SELECT * FROM bookings WHERE id = ?').bind(id).first();
  if (!row || row.patient_phone !== phone || (row.status !== 'confirmed' && row.status !== 'paid' && row.status !== 'cancelled')) {
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO cancel_misses (ip_hash, at) VALUES (?, ?)').bind(ip, now),
      env.DB.prepare('DELETE FROM cancel_misses WHERE at < ?').bind(ago(86400e3))   // forget old entries
    ]);
    return json(404, { error: 'no_match', message: 'This mobile number does not match the booking. Please enter the number you booked with.' });
  }
  const b = JSON.parse(row.data);
  b.id = row.id;
  const reply = (already, cancelled, emailed) => json(200, {
    ok: true, already,
    booking: { id: b.id, status: 'cancelled', cancelled: { at: cancelled.at, reason: cancelled.reason, note: cancelled.note }, patient: { name: b.patient.name, email: b.patient.email } },
    emailed
  });
  if (row.status === 'cancelled') {
    return reply(true, { at: row.cancelled_at, reason: row.cancel_reason, note: row.cancel_note || '' }, row.cancel_emailed ? JSON.parse(row.cancel_emailed) : []);
  }
  if (slotTime(b.day, b.slot) <= Date.now()) {
    return json(409, { error: 'too_late', message: `This appointment time has already started, so it can no longer be cancelled here. Please WhatsApp or call us on ${c.contactPhone}.` });
  }
  b.cancelled = { at: new Date().toISOString(), reason, note, was: row.status };
  b.status = 'cancelled';
  // only the request that really changes the row sends the emails (two clicks at once cancel once)
  const upd = await env.DB.prepare(`UPDATE bookings SET status = 'cancelled', cancelled_at = ?, cancel_reason = ?, cancel_note = ?, data = ?
    WHERE id = ? AND status != 'cancelled'`).bind(b.cancelled.at, reason, note, JSON.stringify(b), b.id).run();
  if (!upd.meta || !upd.meta.changes) {
    const now = await env.DB.prepare('SELECT cancelled_at, cancel_reason, cancel_note, cancel_emailed FROM bookings WHERE id = ?').bind(b.id).first();
    return reply(true, { at: now.cancelled_at, reason: now.cancel_reason, note: now.cancel_note || '' }, now.cancel_emailed ? JSON.parse(now.cancel_emailed) : []);
  }
  const emailed = await sendMails(c, cancelMails(c, b));
  await env.DB.prepare('UPDATE bookings SET cancel_emailed = ? WHERE id = ?').bind(JSON.stringify(emailed), b.id).run();
  return reply(false, b.cancelled, emailed);
}

/* "Get a call back" forms on the home page: a mobile number (and, from the larger form, a name and
   what it is about). Saved and emailed to the lab, who then phone the person. */
async function callback(request, env, c) {
  const { body, error } = await readJson(request);
  if (error) return error;
  const phone = String(body.phone || '').replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');
  const name = String(body.name || '').replace(/\s+/g, ' ').trim();
  const kind = body.kind === 'support' ? 'support' : 'booking';
  const errs = [];
  if (!/^[6-9]\d{9}$/.test(phone)) errs.push('phone');
  if (name && (name.length < 2 || name.length > 80)) errs.push('name');
  if (errs.length) return json(400, { error: 'invalid', fields: errs, message: errs[0] === 'phone' ? 'Please enter a valid 10-digit mobile number.' : 'Please enter your name (2 to 80 letters).' });
  const ip = await ipHash(request);
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM callbacks WHERE ip_hash = ? AND at > ?').bind(ip, ago(60 * 60e3)).first('n');
  if (recent >= CALLBACKS_PER_HOUR) {
    return json(429, { error: 'too_many', message: `Several call backs have been asked for from this connection in the last hour. Please WhatsApp or call us on ${c.contactPhone}.` });
  }
  // already with the lab within the last 30 minutes: do not email again
  const prev = await env.DB.prepare('SELECT id FROM callbacks WHERE phone = ? AND at > ? AND emailed = 1 LIMIT 1').bind(phone, ago(CALLBACK_REPEAT)).first();
  if (prev) return json(200, { ok: true, repeat: true, emailed: true });
  const cb = { id: 'CB-' + randHex(4), at: new Date().toISOString(), kind, phone, name, consent: body.consent === true };
  await env.DB.prepare('INSERT INTO callbacks (id, at, kind, phone, name, consent, ip_hash) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(cb.id, cb.at, kind, phone, name || null, cb.consent ? 1 : 0, ip).run();
  let emailed = false;
  if (teamTo(c).length) {
    const m = callbackEmail(c, cb);
    emailed = (await sendMails(c, [['team', { to: teamTo(c), subject: `Call back request — ${cb.name || 'no name'}, ${phone} (${CALLBACK_KINDS[kind]})`, text: m.text, html: m.html }]])).length > 0;
  }
  if (emailed) await env.DB.prepare('UPDATE callbacks SET emailed = 1 WHERE id = ?').bind(cb.id).run();
  return json(200, { ok: true, emailed });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // wrangler.jsonc sends only /api/* here; anything else is a file of the website
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    const c = cfgOf(env);
    const p = url.pathname.replace(/\/+$/, '');
    const m = request.method;
    try {
      if (p === '/api/config' && (m === 'GET' || m === 'HEAD')) {
        return json(200, { brand: c.brand, keyId: null, paymentsReady: false });   // online payment is off (pay at collection)
      }
      if (p === '/api/bookings' && m === 'POST') return await createBooking(request, env, c);
      const cancel = p.match(/^\/api\/bookings\/([^/]+)\/cancel$/);
      if (cancel && m === 'POST') return await cancelBooking(request, env, c, cancel[1]);
      if (p === '/api/callback' && m === 'POST') return await callback(request, env, c);
      if (['/api/orders', '/api/payments/verify', '/api/razorpay/webhook'].includes(p)) {
        return json(503, { error: 'payments_not_configured', message: 'Online payment is not set up yet.' });
      }
      return json(404, { error: 'not_found' });
    } catch (e) {
      console.error('[error]', m, p, e && e.stack ? e.stack : e);
      return json(500, { error: 'server_error', message: 'Something went wrong. Please try again.' });
    }
  }
};
