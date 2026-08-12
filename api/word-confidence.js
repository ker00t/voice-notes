// Real per-word ASR confidence, off-device — the piece Transformers.js's
// on-device Whisper pipeline can't give us at all (see transcript-style.js for
// why: model.generate() supports output_scores, but the pipeline wrapper never
// reads scores off the result, so they never reach the app even if requested).
// Only ever called for the rare word the on-device proxy already suspects is
// garbled — this refines that guess with a real signal, it doesn't replace
// on-device transcription as the primary path. The Deepgram API key stays a
// server-side secret (a Vercel environment variable); it's never sent to or
// readable by the client.
export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const apiKey = process.env.DEEPGRAM_API_KEY;
  if (!apiKey) {
    res.status(500).json({ error: "DEEPGRAM_API_KEY is not configured" });
    return;
  }

  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const audio = Buffer.concat(chunks);

    if (audio.length === 0) {
      res.status(400).json({ error: "No audio received" });
      return;
    }

    const deepgramRes = await fetch("https://api.deepgram.com/v1/listen?model=nova-2&smart_format=false", {
      method: "POST",
      headers: {
        Authorization: `Token ${apiKey}`,
        "Content-Type": "audio/wav",
      },
      body: audio,
    });

    if (!deepgramRes.ok) {
      res.status(502).json({ error: "Upstream ASR request failed" });
      return;
    }

    const data = await deepgramRes.json();
    const words = data?.results?.channels?.[0]?.alternatives?.[0]?.words || [];

    if (!words.length) {
      // Deepgram heard nothing usable in a clip Whisper already transcribed
      // something for — that disagreement is itself a meaningful (low)
      // confidence signal, not just "no data."
      res.status(200).json({ confidence: 0 });
      return;
    }

    // A flagged snippet is short enough (a single word) that Deepgram usually
    // returns just one word back, but average across whatever it does return
    // rather than assuming exactly one.
    const avgConfidence = words.reduce((sum, w) => sum + (w.confidence ?? 0), 0) / words.length;
    res.status(200).json({ confidence: avgConfidence });
  } catch (err) {
    console.error("word-confidence handler failed:", err);
    res.status(500).json({ error: "Failed to process audio" });
  }
}
