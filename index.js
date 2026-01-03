import express from "express";
import cors from "cors";
import helmet from "helmet";
import crypto from "crypto";
import { Redis } from "@upstash/redis";

const app = express();
app.use(cors());
app.use(helmet());
app.use(express.json());

const redis = Redis.fromEnv();
const PORT = process.env.PORT || 3000;

// ENV
const PASTEFY_TOKEN = process.env.9CuH2X1vW8NRUv8JniTdblKMZ2G8RzfjeTror9e9SPErUbYZe5e0PiqVAQp2;
const LINK4M_TOKEN = process.env.69590804d74e8d1ce9564fb7;
const ADMIN_TOKEN = process.env.04102012;

// TTL
const PENDING_TTL = 30 * 60;        // 30 phút
const ACTIVE_TTL  = 24 * 60 * 60;   // 24h
const KICK_TTL    = 5 * 60;         // 5 phút

function nowMs() { return Date.now(); }
function genKey() { return crypto.randomBytes(24).toString("base64url"); }

function requireAdmin(req, res, next) {
  const t = req.headers["x-admin-token"];
  if (!t || t !== ADMIN_TOKEN) return res.status(401).json({ ok: false, error: "UNAUTHORIZED" });
  next();
}

async function isBlacklisted(hwid) {
  return (await redis.get(`blacklist:${hwid}`)) || null;
}

async function createPastefyPublicNote({ title, content }) {
  if (!PASTEFY_TOKEN) throw new Error("Missing PASTEFY_TOKEN");

  const r = await fetch("https://pastefy.app/api/v2/paste", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${PASTEFY_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      title,
      content,
      visibility: "public",
      encrypted: false,
      type: "text"
    })
  });

  if (!r.ok) {
    const text = await r.text().catch(() => "");
    throw new Error(`Pastefy create failed: ${r.status} ${text}`);
  }

  const data = await r.json();
  const paste = data?.paste;
  const id = paste?.id;
  const rawUrl = paste?.raw_url;
  const viewUrl = id ? `https://pastefy.app/${id}` : null;
  return { id, rawUrl, viewUrl };
}

// Link4m shorten
async function createLink4m(longUrl) {
  if (!LINK4M_TOKEN) throw new Error("Missing LINK4M_TOKEN");

  const api = `https://link4m.co/api-shorten/v2?api=${LINK4M_TOKEN}&url=${encodeURIComponent(longUrl)}`;
  const r = await fetch(api);
  const j = await r.json();

  if (j.status !== "success" || !j.shortenedUrl) {
    throw new Error("Link4m shorten failed: " + JSON.stringify(j));
  }
  return j.shortenedUrl;
}

// ============ USER ============

// 1) getkey: tạo Pastefy -> shorten Link4m -> trả getKeyLink
app.get("/v1/getkey", async (req, res) => {
  try {
    const hwid = String(req.query.hwid || "").trim();
    if (!hwid) return res.status(400).json({ ok: false, error: "MISSING_HWID" });

    const bl = await isBlacklisted(hwid);
    if (bl) return res.status(403).json({ ok: false, error: "BLACKLISTED", info: bl });

    // nếu đang active => trả time còn sống
    const active = await redis.get(`active:${hwid}`);
    if (active?.expiresAt) {
      const left = Math.max(0, Math.floor((active.expiresAt - nowMs()) / 1000));
      return res.json({ ok: true, mode: "ACTIVE", secondsLeft: left, expiresAt: active.expiresAt });
    }

    // nếu còn pending => trả lại link cũ (không tạo mới)
    const pending = await redis.get(`pending:${hwid}`);
    if (pending?.key && (pending?.link4mUrl || pending?.pasteUrl)) {
      const ttl = await redis.ttl(`pending:${hwid}`);
      return res.json({
        ok: true,
        mode: "PENDING_EXISTS",
        getKeyLink: pending.link4mUrl || pending.pasteUrl,
        pendingSecondsLeft: ttl
      });
    }

    // tạo pending mới
    const key = genKey();

    const noteText =
`HWIND KEY (pending 30m)
KEY: ${key}

Nhập key vào UI để kích hoạt 24h.
(Đây là note public)`;

    const paste = await createPastefyPublicNote({
      title: `HWIND KEY - ${hwid.slice(0, 10)}`,
      content: noteText
    });

    const pasteUrl = paste.viewUrl || paste.rawUrl;

    // shorten link4m (nếu fail thì fallback pasteUrl)
    let link4mUrl = null;
    try { link4mUrl = await createLink4m(pasteUrl); } catch { link4mUrl = null; }

    await redis.set(
      `pending:${hwid}`,
      { key, createdAt: nowMs(), pasteId: paste.id, pasteUrl, link4mUrl },
      { ex: PENDING_TTL }
    );

    return res.json({
      ok: true,
      mode: "PENDING_CREATED",
      getKeyLink: link4mUrl || pasteUrl,
      expiresIn: PENDING_TTL
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "SERVER_ERROR", message: String(e?.message || e) });
  }
});

// 2) redeem: nhập key -> active 24h
app.post("/v1/redeem", async (req, res) => {
  try {
    const hwid = String(req.body?.hwid || "").trim();
    const key = String(req.body?.key || "").trim();
    if (!hwid || !key) return res.status(400).json({ ok: false, error: "MISSING_HWID_OR_KEY" });

    const bl = await isBlacklisted(hwid);
    if (bl) return res.status(403).json({ ok: false, error: "BLACKLISTED", info: bl });

    const active = await redis.get(`active:${hwid}`);
    if (active?.expiresAt) {
      const left = Math.max(0, Math.floor((active.expiresAt - nowMs()) / 1000));
      return res.json({ ok: true, mode: "ALREADY_ACTIVE", secondsLeft: left, expiresAt: active.expiresAt });
    }

    const pending = await redis.get(`pending:${hwid}`);
    if (!pending?.key) return res.status(404).json({ ok: false, error: "NO_PENDING_KEY" });
    if (pending.key !== key) return res.status(401).json({ ok: false, error: "INVALID_KEY" });

    const activatedAt = nowMs();
    const expiresAt = activatedAt + ACTIVE_TTL * 1000;

    await redis.set(`active:${hwid}`, { key, activatedAt, expiresAt }, { ex: ACTIVE_TTL });
    await redis.del(`pending:${hwid}`);

    return res.json({ ok: true, mode: "ACTIVATED", expiresAt, secondsLeft: ACTIVE_TTL });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "SERVER_ERROR", message: String(e?.message || e) });
  }
});

app.get("/v1/status", async (req, res) => {
  try {
    const hwid = String(req.query.hwid || "").trim();
    if (!hwid) return res.status(400).json({ ok: false, error: "MISSING_HWID" });

    const bl = await isBlacklisted(hwid);
    if (bl) return res.status(403).json({ ok: false, error: "BLACKLISTED", info: bl });

    const active = await redis.get(`active:${hwid}`);
    if (!active?.expiresAt) return res.json({ ok: true, valid: false, secondsLeft: 0 });

    const left = Math.max(0, Math.floor((active.expiresAt - nowMs()) / 1000));
    return res.json({ ok: true, valid: left > 0, secondsLeft: left, expiresAt: active.expiresAt });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "SERVER_ERROR", message: String(e?.message || e) });
  }
});

// poll: script check kick + check time
app.get("/v1/poll", async (req, res) => {
  try {
    const hwid = String(req.query.hwid || "").trim();
    if (!hwid) return res.status(400).json({ ok: false, error: "MISSING_HWID" });

    const bl = await isBlacklisted(hwid);
    if (bl) return res.status(403).json({ ok: false, error: "BLACKLISTED", info: bl });

    const kick = await redis.get(`kick:${hwid}`);

    const active = await redis.get(`active:${hwid}`);
    let secondsLeft = 0;
    let valid = false;
    if (active?.expiresAt) {
      secondsLeft = Math.max(0, Math.floor((active.expiresAt - nowMs()) / 1000));
      valid = secondsLeft > 0;
    }

    return res.json({ ok: true, valid, secondsLeft, expiresAt: active?.expiresAt || null, kick: kick || null });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "SERVER_ERROR", message: String(e?.message || e) });
  }
});

// ============ ADMIN ============
app.get("/admin/actives", requireAdmin, async (req, res) => {
  try {
    let cursor = 0;
    const out = [];

    do {
      const [nextCursor, keys] = await redis.scan(cursor, { match: "active:*", count: 200 });
      cursor = Number(nextCursor);

      for (const k of keys) {
        const hwid = String(k).slice("active:".length);
        const v = await redis.get(k);
        if (!v?.expiresAt) continue;

        const left = Math.max(0, Math.floor((v.expiresAt - nowMs()) / 1000));
        out.push({ hwid, secondsLeft: left, expiresAt: v.expiresAt, activatedAt: v.activatedAt });
      }
    } while (cursor !== 0);

    out.sort((a, b) => b.secondsLeft - a.secondsLeft);
    return res.json({ ok: true, count: out.length, items: out });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "SERVER_ERROR", message: String(e?.message || e) });
  }
});

app.post("/admin/blacklist", requireAdmin, async (req, res) => {
  try {
    const hwid = String(req.body?.hwid || "").trim();
    const reason = String(req.body?.reason || "blacklisted").trim();
    if (!hwid) return res.status(400).json({ ok: false, error: "MISSING_HWID" });

    await redis.set(`blacklist:${hwid}`, { reason, at: nowMs() });
    await redis.del(`pending:${hwid}`);
    await redis.del(`active:${hwid}`);

    await redis.set(`kick:${hwid}`, { reason, at: nowMs() }, { ex: KICK_TTL });

    return res.json({ ok: true });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "SERVER_ERROR", message: String(e?.message || e) });
  }
});

app.post("/admin/unblacklist", requireAdmin, async (req, res) => {
  try {
    const hwid = String(req.body?.hwid || "").trim();
    if (!hwid) return res.status(400).json({ ok: false, error: "MISSING_HWID" });

    await redis.del(`blacklist:${hwid}`);
    return res.json({ ok: true });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "SERVER_ERROR", message: String(e?.message || e) });
  }
});

app.post("/admin/kick", requireAdmin, async (req, res) => {
  try {
    const hwid = String(req.body?.hwid || "").trim();
    const reason = String(req.body?.reason || "kicked by admin").trim();
    if (!hwid) return res.status(400).json({ ok: false, error: "MISSING_HWID" });

    await redis.set(`kick:${hwid}`, { reason, at: nowMs() }, { ex: KICK_TTL });
    return res.json({ ok: true });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "SERVER_ERROR", message: String(e?.message || e) });
  }
});

app.get("/", (req, res) => res.send("HWIND Key API OK"));
app.listen(PORT, () => console.log("Listening on", PORT));
