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

/**
 * Builds the default Gemini generator from server env. The SDK client is
 * created lazily per call; only the model, prompt contents, system
 * instruction, temperature, output cap and abort signal are sent — never
 * tool/function declarations or business records.
 */
export function createGeminiGenerator(
  apiKey: string,
  model: string = env.geminiModel,
): GeminiTextGenerator {
  return async ({ systemInstruction, contents, signal }) => {
    const ai = new GoogleGenAI({ apiKey });
    const response = await ai.models.generateContent({
      model,
      contents,
      config: {
        systemInstruction,
        temperature: 0.4,
        maxOutputTokens: 900,
        abortSignal: signal,
      },
    });
    return response.text ?? "";
  };
}
