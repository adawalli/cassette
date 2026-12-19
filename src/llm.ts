import OpenAI, { APIConnectionError, APIError, RateLimitError } from "openai";
import pRetry from "p-retry";
import { logger } from "./logger";
import { EnvSchema, type LlmConfig } from "./schemas";
import { sleep } from "./sleep";

export interface LlmClient {
  /** Generates a response from the LLM. Throws on permanent failures (non-retryable API errors, auth failures). */
  generate(
    prompt: string,
    transcriptText: string,
    llmConfig: LlmConfig,
    responseSchema?: Record<string, unknown>,
  ): Promise<string>;
}

function getTextContent(content: unknown): string {
  if (typeof content === "string") {
    return content.trim();
  }
  // Some OpenAI-compatible backends return an array of content parts instead of a string.
  if (Array.isArray(content)) {
    return content.map(getTextFromContentPart).join("").trim();
  }
  return "";
}

function getTextFromContentPart(part: unknown): string {
  const text = (part as { text?: unknown } | null)?.text;
  return typeof text === "string" ? text : "";
}

const completeReasons = new Set(["stop", "eos_token", "end_turn", "stop_sequence"]);
const lengthReasons = new Set([
  "length",
  "max_tokens",
  "max_output_tokens",
  "max_completion_tokens",
]);

function safeFinishReason(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(value) ? value : "unknown";
}

function tokenCount(value: unknown): number | string {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : "unknown";
}

function isRetryable(error: unknown): boolean {
  if (error instanceof RateLimitError || error instanceof APIConnectionError) {
    return true;
  }
  if (error instanceof APIError && typeof error.status === "number") {
    return error.status >= 500 || error.status === 429;
  }
  return false;
}

export function createOpenAILlmClient(env: NodeJS.ProcessEnv = process.env): LlmClient {
  const parsedEnv = EnvSchema.parse({
    OPENAI_API_KEY: env.OPENAI_API_KEY,
  });

  return {
    async generate(prompt, transcriptText, llmConfig, responseSchema): Promise<string> {
      const client = new OpenAI({
        apiKey: parsedEnv.OPENAI_API_KEY,
        baseURL: llmConfig.base_url,
        timeout: llmConfig.timeout_ms,
        maxRetries: 0,
      });

      // OpenAI reasoning models reject max_tokens. Compatible gateways may
      // still require that spelling, even when they support reasoning_effort.
      const origin = new URL(llmConfig.base_url).origin;
      const directOpenAI = origin === "https://api.openai.com";
      const budget = directOpenAI
        ? { max_completion_tokens: llmConfig.max_tokens }
        : { max_tokens: llmConfig.max_tokens };

      const runRequest = async (): Promise<string> => {
        const response = await client.chat.completions.create({
          model: llmConfig.model,
          ...(llmConfig.temperature === null ? {} : { temperature: llmConfig.temperature }),
          ...(llmConfig.reasoning_effort == null
            ? {}
            : { reasoning_effort: llmConfig.reasoning_effort }),
          ...budget,
          ...(responseSchema
            ? {
                response_format: {
                  type: "json_schema" as const,
                  json_schema: { name: "transcript_cleanup", strict: true, schema: responseSchema },
                },
                // OpenRouter otherwise allows providers to ignore unsupported parameters.
                ...(origin === "https://openrouter.ai"
                  ? { provider: { require_parameters: true } }
                  : {}),
              }
            : {}),
          messages: [
            { role: "system", content: prompt },
            { role: "user", content: transcriptText },
          ],
        });

        const choice = response?.choices?.[0];
        const reason = safeFinishReason(choice?.finish_reason);
        const usage = response?.usage;
        const stats = [
          `finish_reason=${reason}`,
          `prompt_tokens=${tokenCount(usage?.prompt_tokens)}`,
          `completion_tokens=${tokenCount(usage?.completion_tokens)}`,
          `reasoning_tokens=${tokenCount(usage?.completion_tokens_details?.reasoning_tokens)}`,
          `max_tokens=${llmConfig.max_tokens}`,
        ].join(" ");
        logger.debug(`[llm] ${stats}`);

        if (!choice) throw new Error(`LLM response did not include a choice (${stats})`);
        const normalized = reason.toLowerCase();
        const missingReason = choice.finish_reason == null;
        if (
          lengthReasons.has(normalized) ||
          (missingReason && usage && usage.completion_tokens >= llmConfig.max_tokens)
        ) {
          throw new Error(
            `LLM output truncated (${stats}). Check the model's output limit, reasoning effort and cleanup chunk size.`,
          );
        }
        // Some compatible gateways omit the reason on non-streaming replies.
        // Never interpret an explicit, unfamiliar status as a normal stop.
        const gatewayOmittedReason = !directOpenAI && missingReason;
        const message = choice.message;
        if (
          (!gatewayOmittedReason && !completeReasons.has(normalized)) ||
          message?.tool_calls?.length ||
          message?.function_call
        ) {
          throw new Error(`LLM response incomplete (${stats})`);
        }
        if (message?.refusal) throw new Error(`LLM returned a refusal (${stats})`);
        const content = getTextContent(message?.content);
        if (!content) {
          throw new Error(`LLM response did not include text content (${stats})`);
        }
        if (gatewayOmittedReason)
          logger.warn(`[llm] Gateway omitted finish_reason. Cannot verify completion (${stats})`);
        return content;
      };

      return pRetry(runRequest, {
        retries: llmConfig.retries,
        minTimeout: 0,
        shouldRetry: ({ error }) => isRetryable(error),
        onFailedAttempt: async ({ error, attemptNumber, retriesLeft }) => {
          // p-retry calls onFailedAttempt even on the final failure; skip delay when no retry will follow
          if (retriesLeft === 0) {
            return;
          }
          if (error instanceof APIError) {
            const retryAfterMsHeader = error.headers?.get("retry-after-ms");
            const retryAfterHeader = error.headers?.get("retry-after");
            const rawMs = retryAfterMsHeader != null ? Number(retryAfterMsHeader) : NaN;
            const rawSeconds = retryAfterHeader != null ? Number(retryAfterHeader) : NaN;
            const serverWaitMs =
              Number.isFinite(rawMs) && rawMs >= 0
                ? rawMs
                : Number.isFinite(rawSeconds) && rawSeconds >= 0
                  ? rawSeconds * 1000
                  : 0;
            const backoffMs =
              llmConfig.retry_delay_ms * Math.pow(2, attemptNumber - 1) * (1 + Math.random());
            const waitMs = Math.max(serverWaitMs, backoffMs);
            logger.debug(
              `LLM rate limit hit, will retry: status=${error.status}, attempt=${attemptNumber}, retriesLeft=${retriesLeft}, waitMs=${Math.round(waitMs)}`,
            );
            await sleep(waitMs);
          }
        },
      });
    },
  };
}
