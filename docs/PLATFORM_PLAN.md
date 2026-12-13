# HealthyLife Labs: platform plan

Built from the Healthians functional reference. Healthians is used only as a model for features and business flow. HealthyLife keeps its own brand, design and content.

## 1. Where we are today

| Area | Status |
|---|---|
| Catalogue of 3,029 tests and packages, search, categories, conditions | Done ([index.html](../index.html), `assets/data/tests.js`) |
| Cart and multi-test booking | Done |
| Booking flow: tests → patient → address → date and slot → confirm | Done ([book.html](../book.html)) |
| Pay at collection | Done |
| Online payment (Razorpay) | Code exists, switched off, needs keys |
| Confirmation email + calendar invite to customer and lab | Done, needs Gmail App Password |
| "My bookings" | Browser-only (localStorage). Lost if the customer changes phone or browser |
| Storage | One JSON file (`data/bookings.json`) |
| Customer accounts, family profiles, saved addresses | **Missing** |
| Admin dashboard (see and manage bookings) | **Missing**: today the lab only gets an email |
| Booking status after "confirmed" (collected, at lab, report ready) | **Missing** |
| Phlebotomist assignment and collection tracking | **Missing** |
| Report upload and secure download | **Missing** |
| Test detail pages (purpose, preparation, sample type) | **Missing** |
| Pincode / service-area check | **Missing** |
| Reschedule / cancel | **Missing** |
| Radiology, doctor consults, genetic tests, corporate | **Missing**: only if the lab actually offers them |

## 2. User roles

| Role | Can do |
|---|---|
| **Customer** | Search, book, pay, manage family members and addresses, see booking status, download own reports, reschedule or cancel |
| **Phlebotomist** | See own assigned collections for the day, open address and directions, mark "on the way", "collected", "failed (reason)" |
| **Lab staff** | Mark samples received, mark processing, upload report PDFs |
| **Admin** | Everything: bookings, assign phlebotomists, edit tests and prices, manage staff, service areas and slots, view reports and analytics, audit log |

Each staff member gets their own login. A role decides what each screen and API shows. Customers can only ever read their own data.

## 3. Booking-to-report lifecycle

```
booked ─► assigned ─► on_the_way ─► collected ─► received_at_lab ─► processing ─► report_ready
   │          │                         │
   └──────────┴─► cancelled            └─► collection_failed ─► (rescheduled → booked)
```

Every change is stored as an event (who, when, from → to, note). This gives the customer a tracking timeline and the admin an audit trail. The customer is emailed at: booked, assigned (with the phlebotomist's first name), collected, report ready.

## 4. Pages

**Customer side:** home (exists), test detail `/test/<slug>`, package detail with "what's included", package compare, booking (exists), login (email one-time code), My account (profile, family members, addresses), My bookings (server-backed, with tracking timeline), report viewer/download.

**Staff side, `/admin`:** login; dashboard (today's collections, pending, reports due); bookings list with filters and detail; assign phlebotomist; phlebotomist "my day" view (phone-friendly); lab queue + report upload; tests and prices editor; service areas and slots; staff management; audit log.

## 5. Data model (SQLite first, see §8)

```
users            id, email, phone, name, created_at
otp_codes        id, email, code_hash, expires_at, attempts
patients         id, user_id, name, age, gender, relation          -- family profiles
addresses        id, user_id, label, line1, line2, city, pincode
tests            id, name, slug, price, category, sample_type, prep_text, tat_hours, active
packages         id, name, slug, price, active ; package_tests(package_id, test_id)
service_areas    pincode, city, active
slots            id, date, start_time, capacity, booked_count
bookings         id (HL-…), user_id, patient_id, address_id, slot_id, mode(home|lab),
                 status, subtotal, discount, total, pay_mode, created_at
booking_items    booking_id, test_id|package_id, name, price
booking_events   id, booking_id, status, actor_id, note, at
assignments      booking_id, phlebotomist_id, assigned_at
staff            id, name, email, role(admin|phlebotomist|lab), password_hash, active
reports          id, booking_id, patient_id, file_path (encrypted), uploaded_by, uploaded_at
payments         id, booking_id, provider, order_id, payment_id, amount, status
audit_log        id, actor, action, target, ip, at
consents         user_id, kind, version, given_at
```

## 6. API (REST, JSON)

- **Auth:** `POST /api/auth/otp` · `POST /api/auth/verify` · `POST /api/auth/logout` · `POST /api/staff/login`
- **Catalogue:** `GET /api/tests?q=&cat=` · `GET /api/tests/:slug` · `GET /api/packages/:slug` · `GET /api/serviceable/:pincode` · `GET /api/slots?date=&pincode=`
- **Customer:** `GET/POST/PUT/DELETE /api/me/patients` · `…/api/me/addresses` · `GET /api/me/bookings` · `GET /api/me/bookings/:id` (with timeline) · `POST /api/me/bookings/:id/cancel` · `POST /api/me/bookings/:id/reschedule` · `GET /api/me/reports/:id` (streams PDF)
- **Booking:** `POST /api/bookings` (exists, extend) · `POST /api/orders` + `POST /api/payments/verify` + webhook (exist)
- **Admin:** `GET /api/admin/bookings` · `PATCH /api/admin/bookings/:id/status` · `POST /api/admin/bookings/:id/assign` · CRUD `/api/admin/tests`, `/staff`, `/service-areas`, `/slots` · `GET /api/admin/stats` · `GET /api/admin/audit`
- **Phlebotomist:** `GET /api/field/today` · `POST /api/field/bookings/:id/status`
- **Lab:** `GET /api/lab/queue` · `POST /api/lab/bookings/:id/report` (PDF upload)

## 7. Security and privacy (health data)

- HTTPS only in production. Login sessions in httpOnly, Secure, SameSite cookies. Passwords hashed (scrypt). One-time codes hashed, short-lived, attempt-limited.
- Report PDFs are encrypted at rest (AES-256-GCM, key in `.env`), never served as static files, and streamed only to the owner or staff after a permission check.
- Every staff read of patient data or reports, and every status change, goes into `audit_log`.
- Consent recorded at booking (data use for testing and reports). Privacy policy page.
- Designed with India's **Digital Personal Data Protection Act, 2023** in mind: collect only what's needed, allow account deletion, keep a retention policy. Get a professional legal review before launch.
- Rate limits on login and booking. Input validation on every API. No secrets in the browser.
- Nightly backup of the database and the encrypted reports folder.
- No automated "your result means X" interpretation. Reports show the lab's values and reference ranges. Interpretation is left to a doctor.

## 8. Technology decision

The reference suggests React/Next.js + PostgreSQL + Redis. **Recommendation: don't rewrite yet.** The current vanilla HTML + Node/Express site works and is tested. For one lab with hundreds of bookings a day:

- **SQLite** (`better-sqlite3`, one file, no database server to install) replaces `bookings.json`. The schema above moves to PostgreSQL unchanged when volume or multiple servers demand it.
- Redis is not needed at this size.
- Admin pages are plain HTML + JS like the rest of the site, served under `/admin`.

## 9. Build phases (each one tested end-to-end before the next)

1. **Phase 1: Operations core.** SQLite, staff logins, admin dashboard, booking statuses + timeline, phlebotomist assignment and "my day", status emails. *The biggest gap: today the lab has no way to manage bookings.*
2. **Phase 2: Customer accounts.** Email one-time-code login, family members, saved addresses, server-backed My bookings with tracking, cancel/reschedule.
3. **Phase 3: Reports.** Lab uploads PDF → encrypted storage → "report ready" email → secure download in My account. Audit log, consent.
4. **Phase 4: Discovery and conversion.** Test and package detail pages with preparation instructions, package compare, pincode check, slot capacity, turn on Razorpay.
5. **Phase 5: Optional services.** Corporate enquiry form, health articles/FAQ, and radiology, doctor consults or genetic tests only if the lab actually provides them.

## 10. Decisions needed from the business

- Which pincodes or areas does home collection cover, and how many collections per slot?
- Who are the staff (admin, phlebotomists, lab) and their emails?
- Does the lab offer radiology, doctor consults or genetic tests, or only pathology?
- Sample type, preparation and report turnaround time for the main tests (needed for the detail pages; must come from the lab, not be invented).
- Hosting: where will this run live (VPS, Render, Railway…)? A domain with HTTPS is required before real patient data is collected.
