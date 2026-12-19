'use strict';

/*
 * HealthyLife labs.in booking server
 * - Serves the website (index.html, book.html, assets/)
 * - POST /api/orders              creates a pending booking + Razorpay order (prices come from the server catalogue)
 * - POST /api/bookings          books without online payment (payable at collection), saves, sends emails
 * - POST /api/payments/verify     verifies the Razorpay checkout signature, marks the booking paid, sends emails
 * - POST /api/razorpay/webhook    same confirmation via Razorpay webhook (covers a closed browser tab)
 * - POST /api/callback            "Get a call back" request from the home page: saved and emailed to the lab
 * Emails go out exactly once per booking, only after the payment is verified.
 */

const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
require('dotenv').config({ path: path.join(ROOT, '.env') });

const express = require('express');
const nodemailer = require('nodemailer');

const env = (k, d = '') => (process.env[k] || d).trim();
const CFG = {
  port: Number(env('PORT', '3000')),
  brand: env('BRAND_NAME', 'HealthyLife labs.in'),
  keyId: env('RAZORPAY_KEY_ID'),
  keySecret: env('RAZORPAY_KEY_SECRET'),
  webhookSecret: env('RAZORPAY_WEBHOOK_SECRET'),
  apiBase: env('RAZORPAY_API_BASE', 'https://api.razorpay.com'),
  mailTo: env('BOOKINGS_EMAIL_TO', 'healthylifepathlabs@gmail.com'),   // the lab's inbox gets every booking
  mailFrom: env('MAIL_FROM'),
  mailName: env('MAIL_NAME', 'HealthyLife Labs'),
  contactPhone: env('CONTACT_PHONE', '+91 72497 03817'),
  contactEmail: env('CONTACT_EMAIL', 'healthylifepathlabs@gmail.com'),
  smtp: {
    host: env('SMTP_HOST'),
    port: Number(env('SMTP_PORT', '465')),
    secure: env('SMTP_SECURE', 'true') !== 'false',
    user: env('SMTP_USER'),
    pass: env('SMTP_PASS')
  },
  dataDir: env('DATA_DIR', path.join(ROOT, 'data')),
  // Behind a hosting proxy (Render, Railway, nginx…) set TRUST_PROXY=1, so each visitor's own address and https are seen
  trustProxy: env('TRUST_PROXY'),
  // FORCE_HTTPS=true sends every plain-http visit to https (for the live site; leave off for local testing)
  forceHttps: env('FORCE_HTTPS') === 'true',
  // Most bookings one visitor can make in an hour (stops inbox flooding and bulk emails to strangers)
  bookingsPerHour: Math.max(1, Number(env('BOOKINGS_PER_HOUR', '10')) || 10)
};
const paymentsReady = () => !!(CFG.keyId && CFG.keySecret);

/* ---------------- Catalogue (single source of truth for prices) ---------------- */
function loadCatalogue() {
  const src = fs.readFileSync(path.join(ROOT, 'assets', 'data', 'tests.js'), 'utf8');
  const start = src.indexOf('[', src.indexOf('HL_TESTS='));
  const end = src.lastIndexOf(']');
  return JSON.parse(src.slice(start, end + 1)).map((t, id) => ({ id, name: t[0], price: t[1] }));
}
const CATALOGUE = loadCatalogue();

/* ---------------- Slots (must match book.html) ---------------- */
const SLOTS = ['06:30', '07:30', '08:30', '09:30', '10:30', '12:00', '15:00', '17:00'];
const slotTime = (day, slot) => Date.parse(`${day}T${slot}:00+05:30`); // India time
const slotLabel = s => {
  const [h, m] = s.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h >= 12 ? 'pm' : 'am'}`;
};
const dayLabel = d => new Date(`${d}T12:00:00+05:30`).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
const inr = n => '₹' + Math.round(n).toLocaleString('en-IN');

/* ---------------- Storage (JSON file; swap for PostgreSQL later) ---------------- */
const DB_FILE = path.join(CFG.dataDir, 'bookings.json');
let queue = Promise.resolve();
const serial = fn => (queue = queue.then(fn, fn)); // one write at a time

async function readAll() {
  try { return JSON.parse(await fsp.readFile(DB_FILE, 'utf8')); } catch (e) { return []; }
}
async function writeAll(list) {
  await fsp.mkdir(CFG.dataDir, { recursive: true });
  const tmp = DB_FILE + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(list, null, 2));
  await fsp.rename(tmp, DB_FILE);
}

/* ---------------- Razorpay ---------------- */
async function createRazorpayOrder(amountPaise, receipt, notes) {
  const res = await fetch(CFG.apiBase + '/v1/orders', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Basic ' + Buffer.from(CFG.keyId + ':' + CFG.keySecret).toString('base64')
    },
    body: JSON.stringify({ amount: amountPaise, currency: 'INR', receipt, notes })
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.id) {
    const msg = (body.error && body.error.description) || ('HTTP ' + res.status);
    throw new Error('Razorpay order failed: ' + msg);
  }
  return body;
}
const hmac = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');
const safeEq = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/* ---------------- Email ---------------- */
// Ready to send for real only when the SMTP account and its password are both set
const smtpReady = () => !!(CFG.smtp.host && (!CFG.smtp.user || CFG.smtp.pass));
const fromAddress = () => CFG.mailFrom || (CFG.smtp.user ? `"${CFG.mailName}" <${CFG.smtp.user}>` : `"${CFG.mailName}" <no-reply@localhost>`);
let transport;
function getTransport() {
  if (transport) return transport;
  if (smtpReady()) {
    transport = nodemailer.createTransport({
      host: CFG.smtp.host,
      port: CFG.smtp.port,
      secure: CFG.smtp.secure,
      auth: CFG.smtp.user ? { user: CFG.smtp.user, pass: CFG.smtp.pass } : undefined
    });
  } else {
    // No working SMTP account: write emails to data/outbox so nothing is lost while testing
    transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
    transport.__outbox = true;
  }
  return transport;
}
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const isPaid = b => b.status === 'paid';
const totalLabel = b => isPaid(b) ? 'Total paid' : 'Payable at collection';
const whereLabel = b => b.mode === 'home'
  ? `Home collection: ${b.addr.line}${b.addr.land ? ', near ' + b.addr.land : ''} — ${b.addr.pin}`
  : 'Lab visit (walk in at your slot)';
const issuedAt = () => new Date().toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' }) + ' IST';

function bookingRows(b, forTeam) {
  return [
    ['Patient', `${b.patient.name}, ${b.patient.age} yrs, ${b.patient.gender}`],
    ...(b.patient.height ? [['Height', `${b.patient.height} cm`]] : []),
    ...(b.patient.weight ? [['Weight', `${b.patient.weight} kg`]] : []),
    ['Date', dayLabel(b.day)],
    ['Time', slotLabel(b.slot)],
    ['Collection', b.mode === 'home' ? 'Home collection' : 'Lab visit'],
    ...(b.mode === 'home' ? [['Address', `${b.addr.line}${b.addr.land ? ', near ' + b.addr.land : ''} — ${b.addr.pin}`]] : []),
    ['Mobile', b.patient.phone],
    ...(forTeam ? [['Email', b.patient.email || '—']] : []),
    ['Payment', isPaid(b) ? `${inr(b.total)} paid online` : `${inr(b.total)} payable at collection`]
  ];
}

// One template for both emails. The customer copy is their appointment proof.
function emailHtml(b, forTeam) {
  const title = forTeam ? (isPaid(b) ? 'New paid booking' : 'New booking') : 'Appointment confirmed';
  const intro = forTeam
    ? (isPaid(b) ? 'Payment has been verified for this booking.' : 'Payment is to be collected at sample collection.')
    : `Dear ${b.patient.name}, your appointment with ${CFG.mailName} is confirmed. Please keep this email as your appointment proof and show the booking ID at sample collection.`;
  const rows = bookingRows(b, forTeam).map(([k, v]) => `<tr><td style="padding:9px 14px 9px 0;color:#6B625C;white-space:nowrap;vertical-align:top;border-bottom:1px solid #F1E9E3">${esc(k)}</td><td style="padding:9px 0;color:#24201D;font-weight:600;border-bottom:1px solid #F1E9E3">${esc(v)}</td></tr>`).join('');
  const tests = b.tests.map(t => `<tr><td style="padding:8px 14px 8px 0;color:#24201D">${esc(t.name)}</td><td style="padding:8px 0;text-align:right;color:#6B625C;white-space:nowrap">${inr(t.price)}</td></tr>`).join('');
  const wa = CFG.contactPhone.replace(/\D/g, '');
  return `<!doctype html><html><body style="margin:0;padding:0;background:#F6F1EC">
<div style="background:#F6F1EC;padding:28px 12px;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
  <div style="max-width:580px;margin:0 auto;background:#FFFFFF;border-radius:18px;overflow:hidden;border:1px solid #ECE4DE">
    <div style="background:#B85C38;padding:22px 28px;color:#FFFFFF">
      <div style="font-size:22px;font-weight:800;letter-spacing:-.3px">HealthyLife <span style="color:#FFE2D3">Labs</span></div>
      <div style="font-size:13px;opacity:.9;margin-top:2px">Jahan har boond kuch kehti hai.</div>
    </div>
    <div style="padding:28px">
      ${forTeam ? '' : '<div style="display:inline-block;background:#E6F1EB;color:#1E5B4A;font-weight:700;font-size:13px;padding:6px 12px;border-radius:99px">&#10003; Appointment confirmed</div>'}
      <h1 style="margin:14px 0 8px;font-size:24px;line-height:1.25;color:#24201D">${esc(title)}</h1>
      <p style="margin:0 0 20px;color:#4D443E;font-size:15px;line-height:1.55">${esc(intro)}</p>
      <div style="border:2px dashed #E9C9B8;border-radius:14px;padding:16px 18px;text-align:center;background:#FFF8F4">
        <div style="font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#93452A;font-weight:700">Booking ID</div>
        <div style="font-size:28px;font-weight:800;letter-spacing:1px;color:#24201D;margin-top:4px;font-family:Consolas,'Courier New',monospace">${esc(b.id)}</div>
        <div style="font-size:13px;color:#6B625C;margin-top:4px">${esc(dayLabel(b.day))} &middot; ${esc(slotLabel(b.slot))}</div>
      </div>
      <table role="presentation" style="width:100%;border-collapse:collapse;font-size:14.5px;margin-top:18px">${rows}</table>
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
      <p style="margin:20px 0 0;font-size:14px;color:#4D443E;line-height:1.6">Questions or need to reschedule? WhatsApp or call us on <a href="https://wa.me/${wa}" style="color:#B85C38;font-weight:700;text-decoration:none">${esc(CFG.contactPhone)}</a>, or reply to this email.</p>`}
    </div>
    <div style="padding:16px 28px;background:#FAF6F2;border-top:1px solid #ECE4DE;font-size:12px;color:#8E8277;line-height:1.6">
      ${forTeam ? 'Sent automatically by the booking website.' : 'This email is your appointment confirmation. A calendar invite is attached.'}<br>
      Issued ${esc(issuedAt())} &middot; ${esc(CFG.mailName)} &middot; ${esc(CFG.smtp.user || CFG.contactEmail)}
    </div>
  </div>
</div></body></html>`;
}
function emailText(b, forTeam) {
  const title = forTeam ? (isPaid(b) ? 'New paid booking' : 'New booking') : `Appointment confirmed — ${CFG.mailName}`;
  return [
    title, '',
    forTeam ? '' : `Dear ${b.patient.name}, your appointment is confirmed. Keep this email as your appointment proof and show the booking ID at sample collection.`,
    '', `Booking ID: ${b.id}`,
    ...bookingRows(b, forTeam).map(([k, v]) => `${k}: ${v}`),
    '', 'Tests:', ...b.tests.map(t => `- ${t.name}: ${inr(t.price)}`),
    ...(b.discount ? [`Price: ${inr(b.subtotal)}`, `${b.discountPercent}% off: -${inr(b.discount)}`] : []),
    `${totalLabel(b)}: ${inr(b.total)}`,
    ...(forTeam ? [] : ['', 'Some tests need 8-12 hours of fasting; water is fine.', `Questions? WhatsApp or call ${CFG.contactPhone}, or reply to this email.`]),
    '', `Issued ${issuedAt()}`
  ].join('\n');
}

// Calendar invite (.ics) so the appointment lands in the customer's calendar
function icsFor(b) {
  const start = new Date(slotTime(b.day, b.slot));
  const end = new Date(start.getTime() + 30 * 60 * 1000);
  const f = d => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const t = s => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
  // lines longer than 75 bytes are folded (RFC 5545), counting bytes so ₹ and — never overflow or get split
  const fold = line => {
    const out = []; let cur = '', bytes = 0;
    for (const ch of line) {
      const n = Buffer.byteLength(ch);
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
    `SUMMARY:${t(`Sample collection — ${CFG.mailName} (${b.id})`)}`,
    `LOCATION:${t(b.mode === 'home' ? `${b.addr.line}${b.addr.land ? ', near ' + b.addr.land : ''} — ${b.addr.pin}` : CFG.mailName + ' lab')}`,
    `DESCRIPTION:${t(`Booking ID ${b.id}\nTests: ${b.tests.map(x => x.name).join(', ')}\n${totalLabel(b)}: ${inr(b.total)}\nQuestions: ${CFG.contactPhone}`)}`,
    'BEGIN:VALARM', 'TRIGGER:-PT2H', 'ACTION:DISPLAY', `DESCRIPTION:${t('Sample collection in 2 hours')}`, 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR', ''
  ].map(fold).join('\r\n');
}

// Returns true only when the email really left through SMTP
async function sendMail(msg) {
  const t = getTransport();
  const info = await t.sendMail({ from: fromAddress(), ...msg });
  const toText = msg.to && typeof msg.to === 'object' ? msg.to.address : String(msg.to);   // "to" may be { name, address }
  if (t.__outbox) {
    const dir = path.join(CFG.dataDir, 'outbox');
    await fsp.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${Date.now()}-${toText.replace(/[^a-z0-9@._-]/gi, '_')}.eml`);
    await fsp.writeFile(file, info.message);
    console.warn(`[mail] not sent (SMTP not set up), saved to ${path.relative(ROOT, file)}`);
    return false;
  }
  console.log(`[mail] sent to ${toText}: ${info.messageId} ${info.response || ''}`.trim());
  return true;
}

async function sendBookingEmails(b, opts = {}) {
  const sent = [];
  const slot = `${dayLabel(b.day)}, ${slotLabel(b.slot)}`;
  if (opts.customerOnly) {
    // test email: customer copy only
  } else if (CFG.mailTo) {
    const ok = await sendMail({
      to: CFG.mailTo,
      replyTo: b.patient.email || undefined,
      subject: `${isPaid(b) ? 'New paid booking' : 'New booking'} ${b.id} — ${b.patient.name}, ${slot}`,
      text: emailText(b, true),
      html: emailHtml(b, true)
    });
    if (ok) sent.push('team');
  } else {
    console.warn('[mail] BOOKINGS_EMAIL_TO is empty, team email skipped');
  }
  if (b.patient.email) {
    const ok = await sendMail({
      to: { name: b.patient.name, address: b.patient.email },
      replyTo: CFG.mailTo ? CFG.mailTo.split(',')[0].trim() : undefined,
      subject: `Appointment confirmed — ${b.id} · ${slot} | ${CFG.mailName}`,
      text: emailText(b, false),
      html: emailHtml(b, false),
      attachments: [{ filename: `appointment-${b.id}.ics`, content: icsFor(b), contentType: 'text/calendar; charset=utf-8; method=PUBLISH' }]
    });
    if (ok) sent.push('customer');
  }
  return sent;
}

/* ---------------- Cancellation ---------------- */
// Reasons offered on the booking page. Keep in step with CANCEL_REASONS in book.html
const CANCEL_REASONS = [
  "I can't make it at this time",
  'I booked by mistake',
  'I chose the wrong test',
  'My doctor advised otherwise',
  "I'm getting the test done elsewhere",
  'Other reason'
];
const istTime = iso => new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' }) + ' IST';

function cancelRows(b, forTeam) {
  const c = b.cancelled;
  return [
    ['Patient', `${b.patient.name}, ${b.patient.age} yrs, ${b.patient.gender}`],
    ['Was booked for', `${dayLabel(b.day)}, ${slotLabel(b.slot)}`],
    ['Collection', b.mode === 'home' ? `Home collection: ${b.addr.line}${b.addr.land ? ', near ' + b.addr.land : ''} — ${b.addr.pin}` : 'Lab visit'],
    ['Mobile', b.patient.phone],
    ...(forTeam ? [['Email', b.patient.email || '—']] : []),
    ['Tests', b.tests.map(t => t.name).join(', ')],
    ['Total', `${inr(b.total)} ${c.was === 'paid' ? '(paid online)' : '(was payable at collection)'}`],
    ['Reason', c.reason],
    ...(c.note ? [['Details', c.note]] : []),
    ['Cancelled', istTime(c.at)]
  ];
}
function cancelIntro(b, forTeam) {
  const paid = b.cancelled.was === 'paid';
  return forTeam
    ? `${b.patient.name} cancelled this booking on the website.${paid ? ` It was paid online (${inr(b.total)}): please arrange the refund.` : ''}`
    : `Dear ${b.patient.name}, your booking with ${CFG.mailName} has been cancelled as you asked.${paid ? ` You paid ${inr(b.total)} online: we will contact you about your refund.` : ' Nothing is payable.'}`;
}
function cancelEmailHtml(b, forTeam) {
  const rows = cancelRows(b, forTeam).map(([k, v]) => `<tr><td style="padding:9px 14px 9px 0;color:#6B625C;white-space:nowrap;vertical-align:top;border-bottom:1px solid #F1E9E3">${esc(k)}</td><td style="padding:9px 0;color:#24201D;font-weight:600;border-bottom:1px solid #F1E9E3">${esc(v)}</td></tr>`).join('');
  const wa = CFG.contactPhone.replace(/\D/g, '');
  return `<!doctype html><html><body style="margin:0;padding:0;background:#F6F1EC">
<div style="background:#F6F1EC;padding:28px 12px;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
  <div style="max-width:580px;margin:0 auto;background:#FFFFFF;border-radius:18px;overflow:hidden;border:1px solid #ECE4DE">
    <div style="background:#B85C38;padding:22px 28px;color:#FFFFFF">
      <div style="font-size:22px;font-weight:800;letter-spacing:-.3px">HealthyLife <span style="color:#FFE2D3">Labs</span></div>
      <div style="font-size:13px;opacity:.9;margin-top:2px">Jahan har boond kuch kehti hai.</div>
    </div>
    <div style="padding:28px">
      <div style="display:inline-block;background:#F8E5E3;color:#8E2F28;font-weight:700;font-size:13px;padding:6px 12px;border-radius:99px">&#10005; Booking cancelled</div>
      <h1 style="margin:14px 0 8px;font-size:24px;line-height:1.25;color:#24201D">${forTeam ? 'Booking cancelled' : 'Your booking is cancelled'}</h1>
      <p style="margin:0 0 20px;color:#4D443E;font-size:15px;line-height:1.55">${esc(cancelIntro(b, forTeam))}</p>
      <div style="border:2px dashed #E9C9B8;border-radius:14px;padding:16px 18px;text-align:center;background:#FFF8F4">
        <div style="font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#93452A;font-weight:700">Booking ID</div>
        <div style="font-size:28px;font-weight:800;letter-spacing:1px;color:#24201D;margin-top:4px;font-family:Consolas,'Courier New',monospace;text-decoration:line-through">${esc(b.id)}</div>
        <div style="font-size:13px;color:#6B625C;margin-top:4px">Was ${esc(dayLabel(b.day))} &middot; ${esc(slotLabel(b.slot))}</div>
      </div>
      <table role="presentation" style="width:100%;border-collapse:collapse;font-size:14.5px;margin-top:18px">${rows}</table>
      ${forTeam ? '' : `<p style="margin:20px 0 0;font-size:14px;color:#4D443E;line-height:1.6">Cancelled by mistake, or need a new time? Book again on our website, or WhatsApp or call us on <a href="https://wa.me/${wa}" style="color:#B85C38;font-weight:700;text-decoration:none">${esc(CFG.contactPhone)}</a>.</p>`}
    </div>
    <div style="padding:16px 28px;background:#FAF6F2;border-top:1px solid #ECE4DE;font-size:12px;color:#8E8277;line-height:1.6">
      ${forTeam ? 'Sent automatically by the booking website.' : 'If you added this appointment to your calendar, you can remove it.'}<br>
      Issued ${esc(issuedAt())} &middot; ${esc(CFG.mailName)} &middot; ${esc(CFG.smtp.user || CFG.contactEmail)}
    </div>
  </div>
</div></body></html>`;
}
function cancelEmailText(b, forTeam) {
  return [
    forTeam ? 'Booking cancelled' : `Booking cancelled — ${CFG.mailName}`, '',
    cancelIntro(b, forTeam), '',
    `Booking ID: ${b.id}`,
    ...cancelRows(b, forTeam).map(([k, v]) => `${k}: ${v}`),
    ...(forTeam ? [] : ['', `Cancelled by mistake, or need a new time? Book again on our website, or WhatsApp or call ${CFG.contactPhone}.`]),
    '', `Issued ${issuedAt()}`
  ].join('\n');
}
// Each email is tried on its own, so a failure sending one never stops the other
async function sendCancelEmails(b) {
  const sent = [];
  const slot = `${dayLabel(b.day)}, ${slotLabel(b.slot)}`;
  const tryMail = async (who, msg) => {
    try { if (await sendMail(msg)) sent.push(who); } catch (e) { console.error(`[mail] cancellation email (${who}) failed for`, b.id, e.message || e); }
  };
  if (CFG.mailTo) {
    await tryMail('team', {
      to: CFG.mailTo, replyTo: b.patient.email || undefined,
      subject: `Booking cancelled ${b.id} — ${b.patient.name}, ${slot}`,
      text: cancelEmailText(b, true), html: cancelEmailHtml(b, true)
    });
  }
  if (b.patient.email) {
    await tryMail('customer', {
      to: { name: b.patient.name, address: b.patient.email },
      replyTo: CFG.mailTo ? CFG.mailTo.split(',')[0].trim() : undefined,
      subject: `Booking cancelled — ${b.id} · ${slot} | ${CFG.mailName}`,
      text: cancelEmailText(b, false), html: cancelEmailHtml(b, false)
    });
  }
  return sent;
}

// Wrong booking ID / mobile pairs are counted per visitor, so numbers cannot be guessed by trying many
const cancelMisses = new Map();
const MISS_LIMIT = 8, MISS_WINDOW = 15 * 60e3;
function recentMisses(ip) {
  const now = Date.now();
  const list = (cancelMisses.get(ip) || []).filter(t => now - t < MISS_WINDOW);
  if (list.length) cancelMisses.set(ip, list); else cancelMisses.delete(ip);
  return list.length;
}
function addMiss(ip) {
  recentMisses(ip);
  cancelMisses.set(ip, [...(cancelMisses.get(ip) || []), Date.now()]);
  if (cancelMisses.size > 5000) for (const k of cancelMisses.keys()) recentMisses(k);   // forget old entries
}

/* Mark a booking paid exactly once, then email. Safe to call from both verify and webhook. */
function markPaid(bookingId, payment) {
  return serial(async () => {
    const all = await readAll();
    const b = all.find(x => x.id === bookingId);
    if (!b) return { error: 'not_found' };
    if (b.status === 'paid') return { booking: b, already: true };
    b.status = 'paid';
    b.paidAt = new Date().toISOString();
    b.payment = { ...b.payment, ...payment };
    try {
      b.emailed = await sendBookingEmails(b);
      b.emailedAt = new Date().toISOString();
    } catch (e) {
      b.emailError = String(e.message || e);
      console.error('[mail] failed for', b.id, e);
    }
    await writeAll(all);
    return { booking: b };
  });
}

/* ---------------- Validation ---------------- */
// Booking discount applied to every booking. Keep in step with DISCOUNT_PCT in book.html
const DISCOUNT_PERCENT = 30;
function validateOrder(body) {
  const errs = [];
  const ids = Array.isArray(body.tests) ? [...new Set(body.tests.map(Number))] : [];
  if (!ids.length || ids.length > 50 || ids.some(i => !Number.isInteger(i) || !CATALOGUE[i])) errs.push('tests');
  const p = body.patient || {};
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
  const a = body.addr || {};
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
  const tests = ids.map(i => ({ id: i, name: CATALOGUE[i].name, price: CATALOGUE[i].price }));
  const subtotal = tests.reduce((s, t) => s + t.price, 0);
  const discount = Math.round(subtotal * DISCOUNT_PERCENT / 100);
  return {
    order: {
      tests,
      subtotal,
      discountPercent: DISCOUNT_PERCENT,
      discount,
      total: subtotal - discount,
      patient: { name, age, gender: p.gender, phone, email, ...(height ? { height } : {}), ...(weight ? { weight } : {}) },
      mode,
      addr: mode === 'home' ? addr : null,
      day,
      slot
    }
  };
}

/* ---------------- App ---------------- */
const app = express();
app.disable('x-powered-by');
if (CFG.trustProxy) app.set('trust proxy', /^\d+$/.test(CFG.trustProxy) ? Number(CFG.trustProxy) : CFG.trustProxy === 'true' ? true : CFG.trustProxy);

// Security headers on every response. The pages carry their own inline scripts and styles, so those are allowed;
// everything else must come from this site, apart from Razorpay's checkout (used only when online payment is on).
const RZP = 'https://checkout.razorpay.com https://*.razorpay.com';
const cspFor = secure => [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline' ${RZP}`,
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' data: ${RZP}`,
  "font-src 'self'",
  `connect-src 'self' ${RZP} https://api.bigdatacloud.net https://api.postalpincode.in`,   // area name for the home page location box (device location or pincode)
  `frame-src 'self' ${RZP}`,              // the intro preview page shows the site in a frame
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",            // other websites cannot show these pages inside a frame
  ...(secure ? ['upgrade-insecure-requests'] : [])
].join('; ');
let proxyWarned = false;
app.use((req, res, next) => {
  if (!CFG.trustProxy && !proxyWarned && req.get('x-forwarded-for')) {
    proxyWarned = true;
    console.warn('[security] Requests arrive through a proxy. Set TRUST_PROXY=1 in .env so visitor limits and https work per visitor.');
  }
  if (CFG.forceHttps && !req.secure) {
    const host = req.get('host') || '';
    if (!/^[a-z0-9.-]+(:\d{1,5})?$/i.test(host)) return res.status(400).type('text').send('Bad request.');
    if (req.method === 'GET' || req.method === 'HEAD') return res.redirect(301, `https://${host}${req.originalUrl}`);
    return res.status(403).json({ error: 'https_required', message: 'Please use the https address of this site.' });
  }
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'SAMEORIGIN',
    'Content-Security-Policy': cspFor(req.secure),
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(self), usb=(), payment=(self "https://api.razorpay.com" "https://checkout.razorpay.com")',
    'Cross-Origin-Opener-Policy': 'same-origin-allow-popups'
  });
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');   // browsers then refuse plain http for a year
  next();
});

// Bookings per visitor per hour (counts only bookings that passed every check)
const bookingHits = new Map();
const BOOK_WINDOW = 60 * 60e3;
function bookingAllowed(ip) {
  const now = Date.now();
  const list = (bookingHits.get(ip) || []).filter(t => now - t < BOOK_WINDOW);
  if (list.length >= CFG.bookingsPerHour) { bookingHits.set(ip, list); return false; }
  list.push(now);
  bookingHits.set(ip, list);
  if (bookingHits.size > 5000) for (const [k, v] of bookingHits) if (!v.some(t => now - t < BOOK_WINDOW)) bookingHits.delete(k);
  return true;
}
const tooManyBookings = res => res.status(429).json({ error: 'too_many', message: `Several bookings have been made from this connection in the last hour. Please try again later, or WhatsApp or call us on ${CFG.contactPhone}.` });

// Webhook needs the raw body for signature checking, so it is registered before express.json()
app.post('/api/razorpay/webhook', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
  if (!CFG.webhookSecret) return res.status(503).json({ error: 'webhook_not_configured' });
  const sig = req.get('x-razorpay-signature') || '';
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
  if (!safeEq(hmac(CFG.webhookSecret, raw), sig)) return res.status(400).json({ error: 'bad_signature' });
  let evt;
  try { evt = JSON.parse(raw.toString('utf8')); } catch (e) { return res.status(400).json({ error: 'bad_json' }); }
  if (!['payment.captured', 'order.paid'].includes(evt.event)) return res.json({ ok: true, ignored: evt.event });
  const pay = evt.payload && evt.payload.payment && evt.payload.payment.entity;
  if (!pay || !pay.order_id) return res.json({ ok: true, ignored: 'no_payment' });
  const all = await readAll();
  const b = all.find(x => x.payment && x.payment.orderId === pay.order_id);
  if (!b) return res.json({ ok: true, ignored: 'unknown_order' });
  if (Number(pay.amount) !== b.amountPaise || pay.currency !== 'INR') {
    console.error('[webhook] amount mismatch for', b.id);
    return res.json({ ok: true, ignored: 'amount_mismatch' });
  }
  await markPaid(b.id, { paymentId: pay.id, method: pay.method, via: 'webhook' });
  res.json({ ok: true });
});

app.use('/api', express.json({ limit: '50kb' }));

app.get('/api/config', (req, res) => {
  res.json({ brand: CFG.brand, keyId: CFG.keyId || null, paymentsReady: paymentsReady() });
});

app.post('/api/orders', async (req, res) => {
  if (!paymentsReady()) return res.status(503).json({ error: 'payments_not_configured', message: 'Online payment is not set up yet.' });
  const v = validateOrder(req.body || {});
  if (v.errs) return res.status(400).json({ error: 'invalid', fields: v.errs, message: 'Some booking details are missing or invalid.' });
  if (!bookingAllowed(req.ip || 'unknown')) return tooManyBookings(res);
  const id = 'HL-' + v.order.day.replace(/-/g, '').slice(2) + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  const amountPaise = v.order.total * 100;
  try {
    const order = await createRazorpayOrder(amountPaise, id, { bookingId: id });
    const booking = { id, createdAt: new Date().toISOString(), status: 'pending_payment', ...v.order, amountPaise, payment: { orderId: order.id } };
    await serial(async () => { const all = await readAll(); all.push(booking); await writeAll(all); });
    res.json({
      bookingId: id,
      orderId: order.id,
      amount: amountPaise,
      currency: 'INR',
      keyId: CFG.keyId,
      brand: CFG.brand,
      total: v.order.total,
      tests: v.order.tests
    });
  } catch (e) {
    console.error(e);
    res.status(502).json({ error: 'gateway', message: 'Could not start the payment. Please try again.' });
  }
});

// Booking without online payment: validated and priced from the catalogue, saved, emailed once
app.post('/api/bookings', async (req, res) => {
  const v = validateOrder(req.body || {});
  if (v.errs) return res.status(400).json({ error: 'invalid', fields: v.errs, message: 'Some booking details are missing or invalid.' });
  if (!bookingAllowed(req.ip || 'unknown')) return tooManyBookings(res);
  const id = 'HL-' + v.order.day.replace(/-/g, '').slice(2) + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  const bk = { id, createdAt: new Date().toISOString(), status: 'confirmed', ...v.order, payment: { method: 'pay_at_collection' } };
  try {
    bk.emailed = await sendBookingEmails(bk);
    bk.emailedAt = new Date().toISOString();
  } catch (e) {
    bk.emailError = String(e.message || e);
    console.error('[mail] failed for', id, e);
  }
  await serial(async () => { const all = await readAll(); all.push(bk); await writeAll(all); });
  res.json({
    ok: true,
    booking: {
      id, status: bk.status, total: bk.total, tests: bk.tests.map(t => ({ name: t.name, price: t.price })),
      patient: { name: bk.patient.name, email: bk.patient.email }, mode: bk.mode, day: bk.day, slot: bk.slot,
      emailed: bk.emailed || []
    }
  });
});

// Cancel a booking: needs the booking ID and the mobile number it was booked with, plus a reason.
// Emails the lab and the patient once; asking again for a cancelled booking changes nothing.
app.post('/api/bookings/:id/cancel', async (req, res) => {
  const ip = req.ip || 'unknown';
  if (recentMisses(ip) >= MISS_LIMIT) {
    return res.status(429).json({ error: 'too_many', message: `Too many tries. Please wait 15 minutes, or WhatsApp or call us on ${CFG.contactPhone}.` });
  }
  const id = String(req.params.id || '').toUpperCase();
  const body = req.body || {};
  const phone = String(body.phone || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
  const reason = String(body.reason || '');
  const note = String(body.note || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const errs = [];
  if (!/^HL-[0-9A-Z-]{4,30}$/.test(id)) errs.push('id');
  if (!/^[6-9]\d{9}$/.test(phone)) errs.push('phone');
  if (!CANCEL_REASONS.includes(reason)) errs.push('reason');
  else if (reason === 'Other reason' && note.length < 3) errs.push('note');
  if (errs.length) return res.status(400).json({ error: 'invalid', fields: errs, message: 'Please choose a reason and enter the mobile number you booked with.' });

  const r = await serial(async () => {
    const all = await readAll();
    const b = all.find(x => x.id === id);
    if (!b || b.status === 'pending_payment' || !b.patient || b.patient.phone !== phone) return { error: 'no_match' };
    if (b.status === 'cancelled') return { booking: b, already: true };
    if (slotTime(b.day, b.slot) <= Date.now()) return { error: 'too_late' };
    b.cancelled = { at: new Date().toISOString(), reason, note, was: b.status };
    b.status = 'cancelled';
    await writeAll(all);
    return { booking: b };
  });
  if (r.error === 'no_match') {
    addMiss(ip);
    return res.status(404).json({ error: 'no_match', message: 'This mobile number does not match the booking. Please enter the number you booked with.' });
  }
  if (r.error === 'too_late') {
    return res.status(409).json({ error: 'too_late', message: `This appointment time has already started, so it can no longer be cancelled here. Please WhatsApp or call us on ${CFG.contactPhone}.` });
  }
  const b = r.booking;
  let emailed = b.cancelled.emailed || [];
  if (!r.already) {
    emailed = await sendCancelEmails(b);
    await serial(async () => {
      const all = await readAll();
      const x = all.find(y => y.id === id);
      if (x && x.cancelled) { x.cancelled.emailed = emailed; await writeAll(all); }
    });
  }
  res.json({
    ok: true,
    already: !!r.already,
    booking: { id: b.id, status: 'cancelled', cancelled: { at: b.cancelled.at, reason: b.cancelled.reason, note: b.cancelled.note }, patient: { name: b.patient.name, email: b.patient.email } },
    emailed
  });
});

app.post('/api/payments/verify', async (req, res) => {
  const { bookingId, razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: sig } = req.body || {};
  if (!bookingId || !orderId || !paymentId || !sig) return res.status(400).json({ error: 'missing_fields' });
  const all = await readAll();
  const b = all.find(x => x.id === bookingId);
  if (!b || !b.payment || b.payment.orderId !== orderId) return res.status(404).json({ error: 'not_found' });
  if (!safeEq(hmac(CFG.keySecret, orderId + '|' + paymentId), sig)) {
    return res.status(400).json({ error: 'bad_signature', message: 'We could not verify this payment.' });
  }
  const r = await markPaid(bookingId, { paymentId, via: 'checkout' });
  if (r.error) return res.status(404).json({ error: r.error });
  const bk = r.booking;
  res.json({
    ok: true,
    booking: {
      id: bk.id, status: bk.status, total: bk.total, tests: bk.tests.map(t => ({ name: t.name, price: t.price })),
      patient: { name: bk.patient.name, email: bk.patient.email }, mode: bk.mode, day: bk.day, slot: bk.slot,
      emailed: bk.emailed || [], paymentId: bk.payment.paymentId
    }
  });
});

/* ---------------- Call back requests ----------------
   The home page's "Get a call back" forms: a mobile number (and, from the larger form, a name and
   what it is about). Saved in callbacks.json and emailed to the lab, who then phone the person. */
const CB_FILE = path.join(CFG.dataDir, 'callbacks.json');
const CALLBACK_KINDS = { booking: 'New booking', support: 'Support query' };
const CALLBACKS_PER_HOUR = 5;          // per visitor
const CALLBACK_REPEAT = 30 * 60e3;     // the same number asking again within 30 minutes is not emailed twice
const callbackHits = new Map();
function callbackAllowed(ip) {
  const now = Date.now();
  const list = (callbackHits.get(ip) || []).filter(t => now - t < 60 * 60e3);
  if (list.length >= CALLBACKS_PER_HOUR) { callbackHits.set(ip, list); return false; }
  list.push(now);
  callbackHits.set(ip, list);
  if (callbackHits.size > 5000) for (const [k, v] of callbackHits) if (!v.some(t => now - t < 60 * 60e3)) callbackHits.delete(k);
  return true;
}
async function readCallbacks() {
  try { return JSON.parse(await fsp.readFile(CB_FILE, 'utf8')); } catch (e) { return []; }
}
async function writeCallbacks(list) {
  await fsp.mkdir(CFG.dataDir, { recursive: true });
  const tmp = CB_FILE + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(list.slice(-5000), null, 2));   // keep the latest 5,000
  await fsp.rename(tmp, CB_FILE);
}
function callbackEmail(c) {
  const rows = [
    ['About', CALLBACK_KINDS[c.kind]],
    ['Name', c.name || '— (not given)'],
    ['Mobile', '+91 ' + c.phone.slice(0, 5) + ' ' + c.phone.slice(5)],
    ['Asked at', istTime(c.at)]
  ];
  const text = [`Call back request — please phone this person.`, '', ...rows.map(([k, v]) => `${k}: ${v}`), '', `Sent from the "Get a call back" form on ${CFG.brand}.`].join('\n');
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#253858;max-width:520px">
  <h2 style="margin:0 0 6px;font-size:20px">Call back request</h2>
  <p style="margin:0 0 16px;color:#6D787D">Please phone this person.</p>
  <table style="border-collapse:collapse;width:100%;font-size:15px">${rows.map(([k, v]) => `<tr><td style="padding:8px 12px 8px 0;color:#6D787D;white-space:nowrap;vertical-align:top">${esc(k)}</td><td style="padding:8px 0;font-weight:600">${k === 'Mobile' ? `<a href="tel:+91${esc(c.phone)}" style="color:#007076">${esc(v)}</a>` : esc(v)}</td></tr>`).join('')}</table>
  <p style="margin:18px 0 0;font-size:13px;color:#6D787D">Sent from the "Get a call back" form on ${esc(CFG.brand)}.</p>
</div>`;
  return { text, html };
}

app.post('/api/callback', async (req, res) => {
  const body = req.body || {};
  const phone = String(body.phone || '').replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');
  const name = String(body.name || '').replace(/\s+/g, ' ').trim();
  const kind = body.kind === 'support' ? 'support' : 'booking';
  const errs = [];
  if (!/^[6-9]\d{9}$/.test(phone)) errs.push('phone');
  if (name && (name.length < 2 || name.length > 80)) errs.push('name');
  if (errs.length) return res.status(400).json({ error: 'invalid', fields: errs, message: errs[0] === 'phone' ? 'Please enter a valid 10-digit mobile number.' : 'Please enter your name (2 to 80 letters).' });
  if (!callbackAllowed(req.ip || 'unknown')) {
    return res.status(429).json({ error: 'too_many', message: `Several call backs have been asked for from this connection in the last hour. Please WhatsApp or call us on ${CFG.contactPhone}.` });
  }
  const c = { id: 'CB-' + crypto.randomBytes(4).toString('hex').toUpperCase(), at: new Date().toISOString(), kind, phone, name, consent: body.consent === true };
  const repeat = await serial(async () => {
    const all = await readCallbacks();
    const prev = all.slice().reverse().find(x => x.phone === phone && Date.now() - Date.parse(x.at) < CALLBACK_REPEAT);
    if (prev && prev.emailed) return prev;      // already with the lab: do not email again
    all.push(c);
    await writeCallbacks(all);
    return null;
  });
  if (repeat) return res.json({ ok: true, repeat: true, emailed: true });
  let emailed = false;
  if (CFG.mailTo) {
    try {
      const m = callbackEmail(c);
      emailed = await sendMail({ to: CFG.mailTo, subject: `Call back request — ${c.name || 'no name'}, ${phone} (${CALLBACK_KINDS[kind]})`, text: m.text, html: m.html });
    } catch (e) { console.error('[mail] call back email failed for', c.id, e.message || e); }
  }
  if (emailed) {
    await serial(async () => {
      const all = await readCallbacks();
      const x = all.find(y => y.id === c.id);
      if (x) { x.emailed = true; await writeCallbacks(all); }
    });
  }
  res.json({ ok: true, emailed });
});

app.use('/api', (req, res) => res.status(404).json({ error: 'not_found' }));

// Website: only public files are served (never server/, data/ or .env)
app.use('/assets', express.static(path.join(ROOT, 'assets'), {
  fallthrough: false, maxAge: '1h',
  // data files (tests, prices, reviews) change by hand: browsers re-check them on every visit, so edits show at once
  setHeaders: (res, file) => { if (/[\\/]assets[\\/]data[\\/]/.test(file)) res.setHeader('Cache-Control', 'no-cache'); }
}));
app.get(['/', '/index.html'], (req, res) => res.sendFile(path.join(ROOT, 'index.html')));
app.get('/book.html', (req, res) => res.sendFile(path.join(ROOT, 'book.html')));
// Any other address: people get the site's "page not found" page (the same 404.html static hosts use); missing files get plain text
app.use((req, res) => {
  res.status(404);
  if ((req.method === 'GET' || req.method === 'HEAD') && !req.path.startsWith('/assets/') && req.accepts(['html', 'text']) === 'html') {
    return res.sendFile(path.join(ROOT, '404.html'), err => { if (err && !res.headersSent) res.status(404).type('text').send('Not found'); });
  }
  res.type('text').send('Not found');
});

// Any error (broken JSON, a request too large, a bad address…) gets a short answer: never a stack trace or file paths
app.use((err, req, res, next) => {
  const status = Number(err.status || err.statusCode) >= 400 ? Number(err.status || err.statusCode) : 500;
  if (status >= 500) console.error('[error]', req.method, req.originalUrl, err);
  if (res.headersSent) return next(err);
  const text = { 400: 'Bad request.', 403: 'Forbidden.', 404: 'Not found.', 413: 'Request too large.' }[status] || (status < 500 ? 'Bad request.' : 'Something went wrong. Please try again.');
  if (req.path.startsWith('/api/')) return res.status(status).json({ error: status < 500 ? 'bad_request' : 'server_error', message: text });
  res.status(status).type('text').send(text);
});

// node server/server.js --test-email someone@example.com : sends a sample appointment email and exits
const testIdx = process.argv.indexOf('--test-email');
if (testIdx > 0) {
  const to = process.argv[testIdx + 1];
  if (!to || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) { console.error('Usage: npm run test-email -- someone@example.com'); process.exit(1); }
  const day = new Date(Date.now() + 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const t = CATALOGUE[0];
  const sample = { id: 'HL-TEST-' + crypto.randomBytes(2).toString('hex').toUpperCase(), status: 'confirmed', tests: [{ id: t.id, name: t.name, price: t.price }], subtotal: t.price, discountPercent: 30, discount: Math.round(t.price * 0.3), total: t.price - Math.round(t.price * 0.3), patient: { name: 'Test Customer', age: '30', gender: 'Female', phone: '9000000000', email: to }, mode: 'lab', addr: null, day, slot: '08:30', payment: { method: 'pay_at_collection' } };
  console.log(smtpReady() ? 'Sending a test appointment email from ' + fromAddress() + ' to ' + to + ' ...' : 'SMTP is not set up (SMTP_HOST / SMTP_USER / SMTP_PASS in .env), so the email will only be saved to data/outbox/.');
  sendBookingEmails(sample, { customerOnly: true }).then(sent => { console.log(sent.includes('customer') ? 'Done: email delivered to the mail server for ' + to : 'Not delivered.'); process.exit(sent.includes('customer') ? 0 : 2); })
    .catch(e => { console.error('Sending failed:', e.message); if (/Invalid login|535|534|auth/i.test(e.message)) console.error('Gmail refused the login. Use a 16-character App Password for ' + CFG.smtp.user + ' (Google Account > Security > App passwords), not the normal password.'); process.exit(1); });
} else app.listen(CFG.port, () => {
  console.log(`HealthyLife labs.in site running at http://localhost:${CFG.port}`);
  if (!paymentsReady()) console.warn('Razorpay keys missing: set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env');
  if (!CFG.webhookSecret) console.warn('RAZORPAY_WEBHOOK_SECRET missing: webhook confirmations are disabled');
  if (!smtpReady()) console.warn(CFG.smtp.host ? 'SMTP_PASS missing: emails will be saved to data/outbox/ instead of sent. Add the Gmail App Password to .env' : 'SMTP_HOST missing: emails will be saved to data/outbox/ instead of sent');
  else console.log('Emails will be sent from ' + fromAddress());
  if (!CFG.mailTo) console.warn('BOOKINGS_EMAIL_TO missing: the team will not receive booking emails');
});
