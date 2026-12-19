# Live backend setup (Cloudflare Worker + D1 + Gmail)

Yeh guide un ke liye hai jo Cloudflare account sambhalte hain. Ek baar setup karna hai, uske baad har push pe site khud update hoti rahegi.

**Kya badla hai:** Pehle live site pe sirf HTML/CSS/JS chalta tha. Ab `/api/*` (booking, cancel, call back) `src/worker.js` chalata hai:
- bookings Cloudflare ke **D1 database** me save hoti hain,
- lab ko aur patient ko **email** jaata hai (Gmail se),
- website ke pages me kuch nahi badla; baaki sab pehle jaisa static files se chalta hai.

## Kya chahiye
- Node.js 20 ya naya (`node -v` se check karo)
- Us Cloudflare account ka access jisme Worker **healthylife-labs-in** hai
- healthylifepathlabs@gmail.com ka login (App Password banane ke liye)

Saare commands project folder (jisme `wrangler.jsonc` hai) me chalane hain.

## Step 1: Wrangler login (ek baar)
```
npm install
npx wrangler login
```
Browser khulega, Cloudflare account se **Allow** karo.

## Step 2: D1 database banao (ek baar)
```
npx wrangler d1 create healthylife-db
```
Yeh `database_id` print karega (lamba code, jaise `0f3a...-....`). Use `wrangler.jsonc` me yahan paste karo:
```
"database_id": "PASTE-DATABASE-ID-HERE",
```

## Step 3: Tables banao (ek baar)
```
npm run cf:db:remote
```
(yeh `npx wrangler d1 migrations apply healthylife-db --remote` hi hai). "0001_init.sql ✅" dikhna chahiye.

## Step 4: Gmail App Password daalo (ek baar)
1. healthylifepathlabs@gmail.com se login → Google Account → **Security** → **2-Step Verification** ON karo.
2. Usi page pe **App passwords** → naam do "Website" → 16 letters ka password milega.
3. Cloudflare me secret ki tarah daalo (yeh kahin file me save nahi hota):
```
npx wrangler secret put SMTP_PASS
```
Poochne pe woh 16 letters paste karo (spaces ke bina).

Baaki email settings (kis address se jaata hai, lab ka email, phone) `wrangler.jsonc` ke `"vars"` me hain; badalni ho to wahin badlo.

## Step 5: Deploy
- Agar Cloudflare GitHub repo se juda hai: bas `wrangler.jsonc` (database_id ke saath) commit karke push karo, deploy khud ho jayega.
- Nahi to: `npm run cf:deploy`

`wrangler.jsonc` me `"name": "healthylife-labs-in"` dashboard wale Worker ke naam se match hona chahiye, warna deploy fail hoga.

## Step 6: Check karo ki sab chal raha hai
1. `https://healthylife-labs-in.healthylifelabsin.workers.dev/api/config` kholo → `{"brand":"HealthyLife labs.in",...}` aana chahiye (404 nahi).
2. Site pe apne email ke saath ek test booking karo → booking ka confirmation page bolega "Your appointment confirmation has been emailed to …", aur lab inbox me "New booking" email aayega.
3. "My bookings" se wahi booking cancel karo → dono ko cancellation email.
4. Home page pe "Get a Call Back" bharo → lab ko "Call back request" email.

## Bookings kahan dekhein
Cloudflare dashboard → **Storage & Databases → D1 → healthylife-db → Console**:
```sql
SELECT id, status, day, slot, patient_name, patient_phone, tests, total FROM bookings ORDER BY day, slot;
SELECT * FROM callbacks ORDER BY at DESC;
```
Ya terminal se: `npx wrangler d1 execute healthylife-db --remote --command "SELECT id, status, day, slot, patient_name FROM bookings"`

## Backup (hafte me ek baar)
```
npx wrangler d1 export healthylife-db --remote --output backup.sql
```
`backup.sql` sambhal ke rakho (yeh GitHub pe mat daalna, isme patients ka data hai).

## Apne computer pe test karna (optional)
```
copy .dev.vars.example .dev.vars      (Mac/Linux: cp .dev.vars.example .dev.vars)
```
`.dev.vars` me `SMTP_PASS=` ke aage App Password likho, phir:
```
npm run cf:db:local
npm run cf:dev
```
`http://localhost:8787` pe site + booking chalegi (local database alag hota hai, live data pe asar nahi). `.dev.vars` kabhi commit mat karna (`.gitignore` me already hai).

## Agar kuch gadbad ho
| Dikkat | Kya karein |
|---|---|
| Booking ho rahi hai par email nahi aa raha | Dashboard → Workers → healthylife-labs-in → **Logs** me `[mail]` wali line dekho. "could not connect or log in" = App Password galat/missing: Step 4 dobara karo. |
| `/api/config` 404 de raha hai | Deploy purana hai ya fail hua: Workers → Deployments me error dekho. |
| Build me "Could not resolve worker-mailer" | Workers → healthylife-labs-in → Settings → **Builds** → Build command me `npm ci` daalo, phir dobara deploy. |
| Deploy me database ka error | `wrangler.jsonc` me `database_id` sahi paste hua? Step 2. |
| "no such table: bookings" | Step 3 (`npm run cf:db:remote`) nahi chala. |
| Server band ho to? | Pages phir bhi chalenge: booking browser me save hogi aur WhatsApp se lab ko jayegi (pehle jaisa). |

## Aage kuch badalna ho
- Prices / tests: sirf `assets/data/tests.js` badlo; Worker wahi file padhta hai.
- Discount, time slots, cancel reasons: `src/worker.js`, `book.html` aur `server/server.js` teeno me saath badlo.
- Database me naya column/table: `migrations/0002_….sql` nayi file banao (purani mat chhedo), phir `npm run cf:db:remote`.
