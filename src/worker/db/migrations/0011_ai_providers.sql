-- AI providers (Workers AI, OpenAI, Anthropic, Gemini, OpenRouter, or custom OpenAI-compatible)
-- and daily AI usage tracking (requests + tokens) for dashboard meters and cost caps.
CREATE TABLE IF NOT EXISTS ai_providers (
  id INTEGER PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('cloudflare', 'openai', 'anthropic', 'gemini', 'openrouter', 'custom')),
  name TEXT NOT NULL,
  model TEXT NOT NULL,
  config TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN ('unknown', 'connected', 'error')),
  last_error TEXT,
  checked_at INTEGER,
  priority INTEGER NOT NULL DEFAULT 0,
  is_default INTEGER NOT NULL DEFAULT 0,
  daily_limit INTEGER,
  monthly_limit INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_usage (
  provider_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (provider_id, day)
);
