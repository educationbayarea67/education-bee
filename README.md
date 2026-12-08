# Education Bee

Arjun's vocabulary drills and spelling bee practice, as a Home Screen web app.

- Open https://educationbayarea67.github.io/education-bee/ in Safari, then Share → Add to Home Screen.
- Progress is saved in Supabase (tables `marks` and `tips`), shared across devices.
- Hold 🎤 in the Bee to spell out loud; the recording goes to the `stt` Supabase function,
  which calls ElevenLabs speech-to-text with a key kept in Supabase secrets (never in this repo).
- Audio (words, meanings, sentences, letters) was recorded with ElevenLabs and lives in `audio/`.
