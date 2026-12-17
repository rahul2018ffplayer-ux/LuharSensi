# LuharSensi v8 — AI tools with secure user accounts

## New account system

- Username and password registration/sign-in.
- Passwords are hashed with bcryptjs; plaintext passwords are never stored.
- Login state uses server-side sessions stored in PostgreSQL.
- Session cookies are HttpOnly, SameSite=Lax, and Secure in production.
- AI phone identification and AI assistant endpoints require a signed-in account.
- Login/register attempts and AI requests are rate-limited.
- No email address is collected by this basic account system.

## Required Render setup before deploying

This update requires a persistent PostgreSQL database and two environment variables. Do not merge/deploy until these are configured.

1. In the Render dashboard, create a PostgreSQL database for LuharSensi.
2. Open the web service's **Environment** settings.
3. Add `DATABASE_URL` using the database's **Internal Database URL** when the database and web service are in the same Render region.
4. Add `SESSION_SECRET` with a long random value (at least 32 characters). Generate one locally with Node.js:

   ```bash
   node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
   ```

5. Keep the existing `OPENAI_API_KEY` and optional `OPENAI_MODEL` variables.
6. Deploy the branch after these variables are set. The app creates the users table and session table automatically.

Never put database URLs, session secrets, or OpenAI keys in HTML, frontend JavaScript, or GitHub.

## Account rules

- Username: 3–24 characters, letters/numbers/underscore.
- Password: at least 10 characters, maximum 72 UTF-8 bytes.
- Users should choose a unique password and never share it.
- This basic version does not include password reset or email verification.

## Run locally

Requires Node.js 18+ and PostgreSQL.

```bash
npm install
```

Set environment variables before starting:

PowerShell:
```powershell
$env:DATABASE_URL="postgresql://..."
$env:SESSION_SECRET="a-long-random-secret-of-at-least-32-characters"
$env:OPENAI_API_KEY="YOUR_KEY"
npm start
```

Open http://localhost:3000.

## Existing AI features

- `POST /api/identify-phone`: requires sign-in.
- `POST /api/assistant`: requires sign-in.
- `GET /api/auth/me`: reports the current session.
- `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`: account/session actions.

The sensitivity values are still calculated in the browser after phone identification. AI phone identification and chat requests are sent through the server, where the OpenAI key remains private.
