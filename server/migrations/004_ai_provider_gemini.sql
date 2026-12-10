-- 004: the AI provider is Google Gemini. Additive and non-destructive: nothing is dropped, rewritten or deleted.
-- 003 created ai_usage with a column default of 'anthropic'. The application now writes the provider explicitly on every row,
-- so this only corrects the default for any row written by other means. Rows already recorded (none came from a real provider call)
-- keep the value they were written with, so the history stays truthful.
alter table ai_usage alter column provider set default 'gemini';
comment on column ai_usage.error_class is 'machine-readable reason; see AiErrorClass in server/lib/gemini.ts';
comment on column ai_usage.input_tokens is 'provider-reported prompt tokens (Gemini promptTokenCount, which already includes cached content)';
comment on column ai_usage.output_tokens is 'provider-reported output tokens (Gemini candidatesTokenCount + thoughtsTokenCount); null when the provider reported no usage';
