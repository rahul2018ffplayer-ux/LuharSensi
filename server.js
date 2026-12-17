const express = require("express");
const session = require("express-session");
const PgSession = require("connect-pg-simple")(session);
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");
const { rateLimit } = require("express-rate-limit");

const app = express();
const PORT = process.env.PORT || 3000;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-5.6-luna";

if (!process.env.DATABASE_URL) {
  console.error("Missing DATABASE_URL. Add a Render PostgreSQL database before deploying this authentication update.");
  process.exit(1);
}
if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) {
  console.error("Missing/weak SESSION_SECRET. Set a random secret of at least 32 characters.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : undefined
});

app.set("trust proxy", 1);
app.use(express.json({ limit: "32kb" }));

const sessionStore = new PgSession({
  pool,
  createTableIfMissing: true
});

app.use(session({
  store: sessionStore,
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  name: "luharsensi.sid",
  cookie: {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 7 * 24 * 60 * 60 * 1000
  }
}));

app.use(express.static(__dirname));

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many account attempts. Please wait 15 minutes and try again." }
});

const aiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many AI requests. Please wait a little and try again." }
});

function requireAuth(req, res, next) {
  if (!req.session.user) {
    return res.status(401).json({ error: "Please sign in to use LuharSensi AI tools." });
  }
  next();
}

function requireKey(res) {
  if (!OPENAI_API_KEY) {
    res.status(500).json({
      error: "AI backend is not configured. Add OPENAI_API_KEY on the server."
    });
    return false;
  }
  return true;
}

function safeUser(user) {
  return { id: user.id, username: user.username };
}

function regenerateSession(req) {
  return new Promise((resolve, reject) => {
    req.session.regenerate(err => err ? reject(err) : resolve());
  });
}

function saveSession(req) {
  return new Promise((resolve, reject) => {
    req.session.save(err => err ? reject(err) : resolve());
  });
}

app.get("/api/auth/me", (req, res) => {
  res.json({ authenticated: Boolean(req.session.user), user: req.session.user || null });
});

app.post("/api/auth/register", authLimiter, async (req, res) => {
  const username = String(req.body?.username || "").trim().toLowerCase();
  const password = String(req.body?.password || "");

  if (!/^[a-z0-9_]{3,24}$/.test(username)) {
    return res.status(400).json({ error: "Username must be 3–24 characters using letters, numbers, or underscores." });
  }
  if (password.length < 10 || Buffer.byteLength(password, "utf8") > 72) {
    return res.status(400).json({ error: "Password must be at least 10 characters and no more than 72 bytes." });
  }

  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const result = await pool.query(
      "INSERT INTO users (username, password_hash) VALUES ($1, $2) RETURNING id, username",
      [username, passwordHash]
    );

    await regenerateSession(req);
    req.session.user = safeUser(result.rows[0]);
    await saveSession(req);
    res.status(201).json({ user: req.session.user });
  } catch (err) {
    if (err.code === "23505") {
      return res.status(409).json({ error: "That username is already taken. Choose another one." });
    }
    console.error("Registration error:", err.message);
    res.status(500).json({ error: "Could not create your account. Please try again." });
  }
});

app.post("/api/auth/login", authLimiter, async (req, res) => {
  const username = String(req.body?.username || "").trim().toLowerCase();
  const password = String(req.body?.password || "");

  if (!/^[a-z0-9_]{3,24}$/.test(username) || !password || Buffer.byteLength(password, "utf8") > 72) {
    return res.status(400).json({ error: "Enter a valid username and password." });
  }

  try {
    const result = await pool.query(
      "SELECT id, username, password_hash FROM users WHERE username = $1",
      [username]
    );
    const user = result.rows[0];
    const valid = user ? await bcrypt.compare(password, user.password_hash) : false;

    if (!valid) {
      return res.status(401).json({ error: "Username or password is incorrect." });
    }

    await regenerateSession(req);
    req.session.user = safeUser(user);
    await saveSession(req);
    res.json({ user: req.session.user });
  } catch (err) {
    console.error("Login error:", err.message);
    res.status(500).json({ error: "Could not sign in. Please try again." });
  }
});

app.post("/api/auth/logout", (req, res) => {
  req.session.destroy(err => {
    if (err) return res.status(500).json({ error: "Could not sign out. Please try again." });
    res.clearCookie("luharsensi.sid", {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax"
    });
    res.json({ success: true });
  });
});

async function openAI(prompt) {
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${OPENAI_API_KEY}`
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      input: prompt
    })
  });

  const data = await response.json();
  if (!response.ok) {
    console.error("OpenAI API error:", data?.error?.message || response.status);
    throw new Error("The AI service is temporarily unavailable.");
  }

  const text = (data.output || [])
    .flatMap(item => item.content || [])
    .filter(item => item.type === "output_text")
    .map(item => item.text)
    .join("\n")
    .trim();

  if (!text) throw new Error("The AI service returned no text.");
  return text;
}

function parseJson(text) {
  const cleaned = text.replace(/```json|```/g, "").trim();
  const first = cleaned.indexOf("{");
  const last = cleaned.lastIndexOf("}");
  if (first === -1 || last === -1) throw new Error("AI returned invalid identification data.");
  return JSON.parse(cleaned.slice(first, last + 1));
}

app.post("/api/identify-phone", requireAuth, aiLimiter, async (req, res) => {
  if (!requireKey(res)) return;

  const phone = String(req.body?.phone || "").trim().slice(0, 100);
  if (!phone) return res.status(400).json({ error: "Enter a phone model." });

  try {
    const prompt = `
You are the phone-identification engine for LuharSensi, a Free Fire sensitivity website.

User input: "${phone}"

Identify the exact smartphone model if you can do so confidently.
Rules:
- Normalize spelling, abbreviations and casual names.
- Do NOT invent a model.
- If multiple models are plausible, return verified=false.
- Do not use a generic family name when an exact model cannot be determined.
- iPhone and iPad are iOS/iPadOS and should have ios=true.
- For Android phones, give your best-known display refresh rate in Hz.
- Give performance and touch-response classes from 1-100 only when reasonably known; otherwise use conservative values and explain uncertainty in "note".
- confidence must be 0 to 1.
- Return ONLY valid JSON with these keys:
{
  "verified": boolean,
  "brand": string,
  "model": string,
  "ios": boolean,
  "confidence": number,
  "refresh": number,
  "performance": number,
  "touch": number,
  "note": string
}
`;

    const text = await openAI(prompt);
    const result = parseJson(text);

    if (!result.verified || !result.model || Number(result.confidence) < 0.75) {
      return res.json({
        verified: false,
        confidence: Number(result.confidence || 0),
        note: result.note || "Model could not be verified confidently."
      });
    }

    res.json(result);
  } catch (err) {
    console.error("Phone identification error:", err.message);
    res.status(502).json({ error: "Phone identification is temporarily unavailable." });
  }
});

app.post("/api/assistant", requireAuth, aiLimiter, async (req, res) => {
  if (!requireKey(res)) return;

  const question = String(req.body?.question || "").trim().slice(0, 1500);
  const phone = req.body?.phone;
  const playstyle = String(req.body?.playstyle || "movement").slice(0, 40);
  const weapon = String(req.body?.weapon || "Mixed / All weapons").slice(0, 60);

  if (!question) return res.status(400).json({ error: "Type your gaming problem first." });

  try {
    const phoneText = phone
      ? `${String(phone.brand || "").slice(0, 50)} ${String(phone.model || "").slice(0, 80)}`.trim()
      : "No verified phone";

    const prompt = `
You are LuharSensi AI, a concise gaming-settings assistant.
User's verified phone: ${phoneText}
Playstyle: ${playstyle}
Main weapon: ${weapon}
User problem: ${question}

Give practical, safe Free Fire advice.
Do not promise guaranteed headshots.
Do not claim sensitivity can fix hardware/FPS problems.
Suggest changing only a small number of settings at a time and testing them.
Keep the answer under 120 words.
`;

    const answer = await openAI(prompt);
    res.json({ answer });
  } catch (err) {
    console.error("Assistant error:", err.message);
    res.status(502).json({ error: "The AI assistant is temporarily unavailable." });
  }
});

async function start() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY,
      username VARCHAR(24) NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  app.listen(PORT, () => {
    console.log(`LuharSensi running on port ${PORT}`);
  });
}

start().catch(err => {
  console.error("Startup failed:", err.message);
  process.exit(1);
});
