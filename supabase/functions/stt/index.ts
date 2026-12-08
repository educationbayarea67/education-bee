// Speech-to-text for the Bee: takes a short recording of letters being spelled
// and returns what ElevenLabs heard. The ElevenLabs key lives in Supabase secrets,
// never in the app.
const ALLOWED = ["https://educationbayarea67.github.io"];

function cors(origin: string | null) {
  return {
    "Access-Control-Allow-Origin": origin && ALLOWED.includes(origin) ? origin : ALLOWED[0],
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

Deno.serve(async (req) => {
  const origin = req.headers.get("origin");
  const headers = cors(origin);
  if (req.method === "OPTIONS") return new Response("ok", { headers });
  if (req.method !== "POST" || !origin || !ALLOWED.includes(origin)) {
    return new Response(JSON.stringify({ error: "not allowed" }), { status: 403, headers });
  }
  // ?t=token: a single-use token (valid 15 min, one session) so the app can stream
  // the mic to ElevenLabs live and show letters while they are spoken
  if (new URL(req.url).searchParams.get("t") === "token") {
    const t = await fetch("https://api.elevenlabs.io/v1/single-use-token/realtime_scribe", {
      method: "POST",
      headers: { "xi-api-key": Deno.env.get("ELEVENLABS_API_KEY") ?? "" },
    });
    if (!t.ok) return new Response(JSON.stringify({ error: "token failed" }), { status: 502, headers });
    const tj = await t.json();
    return new Response(JSON.stringify({ token: tj.token ?? "" }), {
      headers: { ...headers, "Content-Type": "application/json" },
    });
  }
  let file: File | null = null;
  try {
    const form = await req.formData();
    const f = form.get("file");
    if (f instanceof File) file = f;
  } catch (_) { /* fall through */ }
  if (!file || file.size === 0 || file.size > 4_000_000) {
    return new Response(JSON.stringify({ error: "bad audio" }), { status: 400, headers });
  }
  const fd = new FormData();
  fd.append("model_id", "scribe_v1");
  fd.append("language_code", "en");
  fd.append("file", file, file.name || "rec.m4a");
  const r = await fetch("https://api.elevenlabs.io/v1/speech-to-text", {
    method: "POST",
    headers: { "xi-api-key": Deno.env.get("ELEVENLABS_API_KEY") ?? "" },
    body: fd,
  });
  if (!r.ok) {
    return new Response(JSON.stringify({ error: "stt failed", status: r.status }), { status: 502, headers });
  }
  const j = await r.json();
  return new Response(JSON.stringify({ text: j.text ?? "" }), {
    headers: { ...headers, "Content-Type": "application/json" },
  });
});
