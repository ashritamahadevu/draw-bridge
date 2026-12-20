// DrawBridge misgrade endpoint (Vercel serverless function).
// Stores dispute reports in the same Upstash Redis as the waitlist.
//   POST /api/misgrade  MisgradeReport JSON  -> { ok }

const REPORTS_KEY = "misgrade:reports";
const MAX_REPORTS = 2000;

function redisConfig() {
  return {
    url: process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN,
  };
}

async function redis(...commands) {
  const { url, token } = redisConfig();
  const res = await fetch(`${url}/pipeline`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(commands),
  });
  if (!res.ok) throw new Error(`redis ${res.status}`);
  return res.json();
}

function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  try { return JSON.parse(req.body || "{}"); } catch { return {}; }
}

function clip(value, max) {
  return String(value ?? "").trim().slice(0, max);
}

function parseReport(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const timestamp = Number(body.timestamp);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  const language = clip(body.language, 40);
  const question = clip(body.question, 4000);
  const studentAnswer = clip(body.studentAnswer, 8000);
  const feedback = clip(body.feedback, 8000);
  const snippetPreview = clip(body.snippetPreview, 2000);
  const judgeConfigId = clip(body.judgeConfigId, 120);
  if (!question || !studentAnswer) return null;
  const tags = Array.isArray(body.conceptTags) ? body.conceptTags : [];
  const conceptTags = tags
    .map((tag) => clip(tag, 80))
    .filter(Boolean)
    .slice(0, 20);
  return {
    timestamp,
    language,
    question,
    studentAnswer,
    feedback,
    snippetPreview,
    conceptTags,
    judgeConfigId,
    receivedAt: new Date().toISOString(),
  };
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const { url, token } = redisConfig();
  if (!url || !token) {
    return res.status(503).json({ error: "not_configured" });
  }

  try {
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return res.status(405).json({ error: "method_not_allowed" });
    }

    const report = parseReport(readBody(req));
    if (!report) {
      return res.status(400).json({ error: "invalid_report" });
    }

    await redis(
      ["LPUSH", REPORTS_KEY, JSON.stringify(report)],
      ["LTRIM", REPORTS_KEY, 0, MAX_REPORTS - 1],
    );

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "server_error" });
  }
};
