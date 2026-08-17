// Generates a "vibe check" title + subtitle from the last 10 real notes' actual
// transcripts, via Claude — the on-device model (Whisper) only transcribes, it
// has no capacity to read tone or write copy, so this is genuinely off-device-only
// functionality (see the on-device-first project note: default to on-device, but
// reach off-device when a feature needs it). The Anthropic key stays a
// server-side secret (a Vercel environment variable); it's never sent to or
// readable by the client. If this fails for any reason, app.js falls back to the
// old static keyword-bucket picker (see pickVibeCheck in app.js) rather than
// skipping the vibe check entirely.
const SYSTEM_PROMPT = `You write "vibe check" captions for a voice-memo app called Word Vomit. Every 10 notes, the app reads them back and drops a caption card into the list, like a friend summarizing the energy of what you've been rambling about.

Voice and tone:
- Quirky, deadpan, gently nihilistic — self-aware about how small and chaotic everyday thoughts are, in an affectionate way.
- NEVER mean, cutting, or insulting toward the person who wrote the notes. Tease the vibe, not the person.
- Feel free to reference millennial-relevant pop culture, nostalgia, or internet/meme culture (anything from 90s/2000s childhood touchstones through recent viral moments) — but only when it genuinely fits the notes' actual content or tone. Don't force a reference into every single one.
- Never mention politics, war, or other heavy/divisive news. If the notes touch on something like that, respond to the FEELING (tired, overwhelmed, whatever) rather than the topic itself.
- No real, identifiable private individuals — public figures/pop culture only, and only in a light, non-political way.

Examples of the target style (for tone reference only, don't reuse these):
- "existential dread" / "Time for a chat with your therapist."
- "chore core" / "Gold medal in Tuesday, honestly."
- "unhinged arc" / "Certified viral-trend chaos. We're obsessed."
- "you go gurrrrl" / "So you saw Hilary Duff too, huh?"

Output a short TITLE (2-4 short words, each its own word since they render as separate stacked/tilted text on the card — no punctuation) and one ONE-SENTENCE subtitle (under 70 characters) capturing the vibe of the notes you're given.`;

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    res.status(500).json({ error: "ANTHROPIC_API_KEY is not configured" });
    return;
  }

  let body;
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    res.status(400).json({ error: "Invalid JSON body" });
    return;
  }

  const transcripts = Array.isArray(body?.transcripts)
    ? body.transcripts.filter((t) => typeof t === "string" && t.trim()).slice(0, 10)
    : [];
  if (!transcripts.length) {
    res.status(400).json({ error: "No transcripts provided" });
    return;
  }

  const notesList = transcripts.map((t, i) => `${i + 1}. ${t}`).join("\n");

  try {
    const anthropicRes = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-haiku-4-5-20251001",
        max_tokens: 300,
        system: SYSTEM_PROMPT,
        messages: [{ role: "user", content: `Here are the last ${transcripts.length} notes:\n${notesList}` }],
        tools: [
          {
            name: "vibe_check",
            description: "Return the generated vibe check title and subtitle.",
            input_schema: {
              type: "object",
              properties: {
                title: {
                  type: "array",
                  items: { type: "string" },
                  minItems: 2,
                  maxItems: 4,
                  description: "2-4 short individual words, no punctuation, each rendered on its own line/tilt.",
                },
                subtitle: {
                  type: "string",
                  description: "One short sentence, under 70 characters.",
                },
              },
              required: ["title", "subtitle"],
            },
          },
        ],
        tool_choice: { type: "tool", name: "vibe_check" },
      }),
    });

    if (!anthropicRes.ok) {
      console.error("Anthropic API error:", anthropicRes.status, await anthropicRes.text());
      res.status(502).json({ error: "Upstream AI request failed" });
      return;
    }

    const data = await anthropicRes.json();
    const toolUse = (data?.content || []).find((block) => block.type === "tool_use");
    const title = Array.isArray(toolUse?.input?.title)
      ? toolUse.input.title.filter((w) => typeof w === "string" && w.trim()).slice(0, 4)
      : [];
    const subtitle = typeof toolUse?.input?.subtitle === "string" ? toolUse.input.subtitle.trim() : "";

    if (!title.length || !subtitle) {
      res.status(502).json({ error: "AI response missing expected fields" });
      return;
    }

    res.status(200).json({ title, subtitle });
  } catch (err) {
    console.error("vibe-check handler failed:", err);
    res.status(500).json({ error: "Failed to generate vibe check" });
  }
}
