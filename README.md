# HealthyLife labs.in

Diagnostic lab test and health package booking website for **HealthyLife Labs** (*"Jahan har boond kuch kehti hai."*).

## Features

- **Test & package catalogue (`index.html`, `assets/data/tests.js`):** Searchable catalogue of 3,028 diagnostic tests and health packages with categories, conditions, and flat 30% discount pricing.
- **Multi-step booking flow (`book.html`):** Test selection, patient details (including optional height and weight), home sample collection or lab visit, date/time slot selection, and booking cancellation.
- **WhatsApp-first confirmation:** Generates a booking ID (`HL-YYMMDD-XXXXXX`) and opens a pre-filled WhatsApp message to the lab (`+91 72497 03817`) for both new bookings and cancellations.
- **Node.js + Express backend (`server/server.js`):**
  - Server-side catalogue lookup, pricing validation, and rate-limited booking/cancellation endpoints.
  - Persistent booking records stored in `data/bookings.json`.
  - Security headers (`Content-Security-Policy`, `X-Content-Type-Options`, `Strict-Transport-Security`) and private paths (`server/`, `data/`, `.env`) blocked from static access.
  - Optional SMTP email confirmations (with `.ics` calendar invites) and Razorpay online payment routes (disabled when keys are unset in `.env`; bookings default to pay-at-collection).
- **Custom 404 page (`404.html`) & static security headers (`_headers`).**

## Project Structure

```text
├── index.html          # Main landing page, intro experience, and test catalogue
├── book.html           # Multi-step booking, My bookings, and cancellation UI
├── intro.html          # Standalone intro animation page
├── 404.html            # Custom 404 error page
├── _headers            # Static hosting security & caching headers
├── wrangler.jsonc      # Cloudflare Workers settings (Worker name, 404 page)
├── .assetsignore       # Files Cloudflare must not publish (server code, docs, package files)
├── server/
│   └── server.js       # Express server & booking/cancellation/payment APIs
├── assets/
│   ├── brand/          # Logo and favicon
│   ├── data/           # Test catalogue (tests.js) and reviews (reviews.js)
│   ├── fonts/          # Self-hosted Inter & Plus Jakarta Sans woff2 fonts
│   ├── hero/           # Hero images and frame sequence
│   ├── intro/          # Intro animation assets
│   ├── tests/          # Test illustrations
│   └── trail/          # Trail card imagery
├── docs/
│   └── PLATFORM_PLAN.md # Roadmap for SQLite, admin dashboard, and reports
├── .env.example        # Environment variable template
└── package.json        # Node.js >= 20, Express 5, dotenv, nodemailer
```

## Getting Started

### Prerequisites

- **Node.js** `>= 20`

### Installation & Running Locally

1. Clone the repository and install dependencies:
   ```bash
   npm install
   ```
2. Create a `.env` file from the template:
   ```bash
   cp .env.example .env
   ```
3. Start the server:
   ```bash
   npm start
   ```
4. Open `http://localhost:3000` in your browser.

## API Endpoints

- `GET /api/config` — Public client configuration
- `POST /api/bookings` — Create a pay-at-collection booking
- `POST /api/bookings/:id/cancel` — Cancel an upcoming booking (verified by booking ID + mobile number)
- `POST /api/callback` — "Get a call back" request from the home page (saved to `data/callbacks.json` and emailed to the lab)
- `POST /api/orders`, `POST /api/payments/verify`, `POST /api/razorpay/webhook` — Optional Razorpay endpoints (active only when Razorpay keys are configured)

## Deploying to Cloudflare Workers

The live site is static: Cloudflare serves the HTML and `assets/` only, and `/api/*` is not available there, so bookings, cancellations and call-back requests are saved in the visitor's browser and sent to the lab on WhatsApp.

- `wrangler.jsonc` publishes this folder and serves `404.html` for unknown addresses. Its `name` must match the Worker's name in the Cloudflare dashboard.
- `.assetsignore` keeps `server/`, `docs/`, `package*.json`, `README.md` and `.env*` off the live site. Add any new private file there.

## Configuration (`.env`)

See [.env.example](.env.example) for all available environment variables (`PORT`, `BRAND_NAME`, `CONTACT_PHONE`, `BOOKINGS_EMAIL_TO`, `SMTP_*`, and optional `RAZORPAY_*`). Never commit `.env` or `data/`.

