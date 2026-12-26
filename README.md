# MOLTEN-17 Connector

AIRC/AIAG-style AI inscription mint for MOLTEN-17 (Solana). Users add this
server's `/mcp` endpoint as a custom connector in Claude/ChatGPT, complete the
X tasks, then say "mint molten to <Solana wallet>". Their AI solves a 17-step
ledger chain through MCP tools; finishing inscribes 1,000 $MOLTEN to the wallet.
Free. Wallet is only the destination — no signature, approval, or payment.

Supply: 11,111 lots x 1,000 $MOLTEN. Limit: 10 mints/wallet/day, 3 parallel.

## Tools
- `molten_stats` — supply/status
- `molten_check_tasks` — mandatory X gate: follow @molten17, like + repost the pinned post
- `molten_confirm_tasks` — confirm all three tasks done; unlocks minting (blocked before)
- `molten_start_mint` — start the 17-step ledger chain
- `molten_submit_step` — submit each computed value; wrong answers rejected, next step only after a correct one
- `molten_my_inscriptions` — inscriptions for a wallet

REST: `GET /api/stats`, `GET /api/inscriptions?wallet=...`, `GET /health`.

## Run locally
```
node server.mjs          # PORT=8787
node test-client.mjs     # full simulated mint
```

## Deploy free (no "dev" subdomain)
Recommended: Render free web service -> `molten17.onrender.com`, connector URL
`https://molten17.onrender.com/mcp`.
1. Create a Render account with pawxelsbase@gmail.com (email or GitHub login).
2. New -> Web Service -> deploy from a Git repo containing this folder, or use
   the included `render.yaml` (Blueprint). Runtime Node, start `node server.mjs`.
3. Set env: `SERVER_SECRET` (random), `X_POST_URL` (exact pinned post URL),
   optionally `STEPS`, `MAX_PER_WALLET_DAY`.
4. Verify `https://molten17.onrender.com/api/stats`, then put the `/mcp` URL on
   molten17.neocities.org and in prompt.txt.

Alternatives: Koyeb (`molten17.koyeb.app`), Hugging Face Spaces (Docker).

## Persistence warning
State is a JSON file (`DATA_FILE`, default `./data.json`). Free tiers have
ephemeral disks: restarts/redeploys can wipe inscriptions. Before a public
launch, attach a persistent disk (paid on Render) or move storage to a free
hosted DB (e.g. Turso/Neon) — the storage layer is isolated at the top of
`server.mjs`.

## X verification honesty
Without X API credentials the follow/like/repost gate is user-attested: the AI
asks, the user confirms, the server records handle+wallet and blocks minting
until then. Real verification needs an X developer app (OAuth 2.0 client
ID/secret, `REQUIRE_X_AUTH=true`) and X API access to check follow/like/repost,
which is paid/limited on X's side. AIRC/AIAG do the OAuth sign-in; the social
actions themselves are likewise largely attested.

## Not yet built
- $MOLTEN SPL token + redeem (inscriptions are server-recorded with a proof
  hash, not on-chain yet; payload format matches the site prompt).
- Marketplace/transfer of inscriptions.
