# agentforyou-drop

Mini app Telegram @theagentyoubot (YAGENT Drop) — https://drop.agentforyou.xyz

Static site: `index.html` + images + `tonconnect-manifest.json`, plus the
server-ledger API at `api/ledger.js` (fresh ledger; old CloudStorage
balances are not migrated).

## Deploy

Terhubung ke project Vercel `agentforyou-drop` (tim tonis-projects).
Setiap push ke branch `main` otomatis deploy ke production.

## Server ledger setup (required before balances work)

The API fails closed until both are configured in the Vercel dashboard:

1. Project `agentforyou-drop` → Storage / Marketplace → install
   Neon Postgres and connect it to the project (provides `DATABASE_URL`).
2. Project → Settings → Environment Variables → add `BOT_TOKEN`
   (the @theagentyoubot token; never commit it) for Production.
3. Redeploy, then open the mini app from Telegram and check Total Balance
   loads from `/api/ledger`.
4. The bot needs no `DATABASE_URL`: withdraw reservations are debited in
   Neon by the mini app (`withdraw_reserve`), and the bot consumes/refunds
   them and posts referral/refund credits through signed `bot_*` API actions
   (Ed25519 claim-signer key; public key pinned in `api/ledger.js`).
   Bot-ledger balances migrate once via a signed `mig` token in the
   Launch App URL.
