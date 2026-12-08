const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };

function json(statusCode, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status: statusCode,
    headers: { ...JSON_HEADERS, ...extraHeaders }
  });
}

export default async (request) => {
  const allowedOrigin = process.env.ALLOWED_ORIGIN || "";
  const origin = request.headers.get("origin") || "";
  const cors = {
    "Access-Control-Allow-Origin": allowedOrigin && origin === allowedOrigin ? allowedOrigin : "null",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin"
  };

  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method !== "POST") return json(405, { error: "Method not allowed" }, cors);
  if (!allowedOrigin || origin !== allowedOrigin) return json(403, { error: "Origin ไม่ได้รับอนุญาต" }, cors);

  const geminiKey = process.env.GEMINI_API_KEY;
  const firebaseApiKey = process.env.FIREBASE_WEB_API_KEY;
  if (!geminiKey || !firebaseApiKey) return json(500, { error: "ยังตั้งค่า Secret ฝั่งเซิร์ฟเวอร์ไม่ครบ" }, cors);

  const authHeader = request.headers.get("authorization") || "";
  const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  if (!idToken) return json(401, { error: "ไม่พบ Firebase sign-in token" }, cors);

  // Validate Firebase ID token with Firebase Identity Toolkit; do not trust client-supplied UID.
  try {
    const verifyRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(firebaseApiKey)}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken }), signal: AbortSignal.timeout(15000)
    });
    if (!verifyRes.ok) return json(401, { error: "การยืนยันตัวตน Firebase ไม่ผ่าน กรุณารีเฟรชหน้าเว็บ" }, cors);
    const verifyData = await verifyRes.json();
    if (!verifyData.users || !verifyData.users[0] || !verifyData.users[0].localId) {
      return json(401, { error: "ไม่พบผู้ใช้งาน Firebase ที่ยืนยันตัวตนแล้ว" }, cors);
    }
  } catch {
    return json(503, { error: "ตรวจสอบ Firebase ไม่สำเร็จ กรุณาลองใหม่" }, cors);
  }

  let payload;
  try { payload = await request.json(); }
  catch { return json(400, { error: "รูปแบบคำขอไม่ถูกต้อง" }, cors); }

  const promptText = payload && payload.promptText;
  const imagePart = payload && payload.imagePart;
  const imageData = imagePart && imagePart.inlineData && imagePart.inlineData.data;
  const mimeType = imagePart && imagePart.inlineData && imagePart.inlineData.mimeType;
  if (typeof promptText !== "string" || promptText.length < 50 || promptText.length > 30000 ||
      typeof imageData !== "string" || imageData.length > 5000000 ||
      !["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif", "application/pdf"].includes(mimeType)) {
    return json(400, { error: "ข้อมูลภาพหรือคำสั่งตรวจสอบไม่ถูกต้อง/มีขนาดเกินกำหนด" }, cors);
  }

  // The browser never receives the Gemini key. Try the same Flash model fallback family as Fix9.
  const models = ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite"];
  let lastMessage = "ไม่สามารถประมวลผลผ่านโมเดล Gemini ได้ในขณะนี้";
  const deadline = Date.now() + 53000; // Stay within Netlify's default 60-second synchronous limit.
  for (const model of models) {
    try {
      const remaining = deadline - Date.now();
      if (remaining < 1000) break;
      const aiRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(geminiKey)}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: promptText }, { inlineData: { data: imageData, mimeType } }] }],
          generationConfig: { responseMimeType: "application/json" }
        }), signal: AbortSignal.timeout(Math.min(48000, remaining))
      });
      const aiData = await aiRes.json().catch(() => ({}));
      if (aiRes.ok) return json(200, aiData, cors);
      lastMessage = aiData && aiData.error && aiData.error.message ? aiData.error.message : `Gemini API HTTP ${aiRes.status}`;
      if (![404, 429, 500, 502, 503, 504].includes(aiRes.status)) break;
    } catch (e) {
      lastMessage = e && e.message ? e.message : String(e);
      break;
    }
  }
  return json(502, { error: lastMessage }, cors);
};
