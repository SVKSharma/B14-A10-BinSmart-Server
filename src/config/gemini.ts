import { GoogleGenAI } from "@google/genai";
import { env } from "./env.js";

/** One prompt turn sent to Gemini (assistant turns use the `model` role). */
export interface GeminiContent {
  role: "user" | "model";
  parts: Array<{ text: string }>;
}

export interface GeminiGenerateInput {
  systemInstruction: string;
  contents: GeminiContent[];
  signal: AbortSignal;
}

/** Injected Gemini text generator (tests replace this; no network in tests). */
export type GeminiTextGenerator = (input: GeminiGenerateInput) => Promise<string>;

/** Ordered unique model list: primary first, secondary fallback only if different. */
export function resolveGeminiModels(
  primaryModel: string,
  fallbackModel?: string,
): string[] {
  const models = [primaryModel];
  if (fallbackModel && fallbackModel !== primaryModel) {
    models.push(fallbackModel);
  }
  return models;
}

/**
 * Tries models in order. A failed or empty primary attempt falls through to
 * the next model; provider errors or abort signals are never swallowed.
 */
export async function generateWithModelFallback(
  models: readonly string[],
  input: GeminiGenerateInput,
  callModel: (
    model: string,
    input: GeminiGenerateInput,
  ) => Promise<string>,
): Promise<string> {
  let lastError: unknown;
  for (const model of models) {
    if (input.signal.aborted) break;
    try {
      const text = await callModel(model, input);
      if (text.trim().length > 0) return text;
      lastError = new Error("Gemini returned an empty reply.");
    } catch (error) {
      lastError = error;
    }
  }
  if (input.signal.aborted) {
    throw Object.assign(new Error("Gemini request aborted."), {
      name: "AbortError",
    });
  }
  if (lastError !== undefined) throw lastError;
  throw new Error("No Gemini model configured.");
}

/**
 * Builds the default Gemini generator from server env. Primary model
 * (`GEMINI_MODEL`, default `gemini-3.5-flash-lite`) is tried first and the
 * fallback (`GEMINI_FALLBACK_MODEL`, default `gemma-4-31b`) is used when the
 * primary fails or returns an empty reply. The SDK client is created lazily
 * per attempt; only the model, prompt contents, system instruction,
 * temperature, output cap and abort signal are sent — never tool/function
 * declarations or business records.
 */
export function createGeminiGenerator(
  apiKey: string,
  primaryModel: string = env.geminiModel,
  fallbackModel: string = env.geminiFallbackModel,
): GeminiTextGenerator {
  const models = resolveGeminiModels(primaryModel, fallbackModel);
  return async (input) =>
    generateWithModelFallback(models, input, async (model, request) => {
      const ai = new GoogleGenAI({ apiKey });
      const response = await ai.models.generateContent({
        model,
        contents: request.contents,
        config: {
          systemInstruction: request.systemInstruction,
          temperature: 0.4,
          maxOutputTokens: 900,
          abortSignal: request.signal,
        },
      });
      return response.text ?? "";
    });
}
