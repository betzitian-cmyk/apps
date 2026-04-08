import type { Config } from "@netlify/functions";
import { OpenRouter } from "@openrouter/sdk";

export default async (req: Request) => {
  if (req.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  try {
    const apiKey = Netlify.env.get("OPENROUTER_API_KEY");
    if (!apiKey) {
      return Response.json(
        { error: "OPENROUTER_API_KEY not configured. Please set it in the Netlify environment variables." },
        { status: 500 }
      );
    }

    const openrouter = new OpenRouter({ apiKey });
    const { adobeData, imageData, systemInstruction, prompt } = await req.json();

    const messages: any[] = [{ role: "system", content: systemInstruction }];

    if (adobeData) {
      messages.push({
        role: "user",
        content: `${prompt}\n\nAdobe Extraction Data:\n${JSON.stringify(adobeData)}`,
      });
    } else if (imageData) {
      messages.push({
        role: "user",
        content: [
          { type: "text", text: prompt },
          {
            type: "image_url",
            image_url: { url: `data:${imageData.mimeType};base64,${imageData.data}` },
          },
        ],
      });
    }

    const stream = await (openrouter.chat as any).send({
      chatRequest: {
        model: "openrouter/free",
        messages,
        response_format: { type: "json_object" },
        stream: true,
      },
    });

    let responseText = "";
    for await (const chunk of stream) {
      const content = chunk.choices[0]?.delta?.content;
      if (content) {
        responseText += content;
      }
    }

    // Clean the response text from markdown code blocks if present
    const cleanedText = responseText
      .replace(/^```json\n?/, "")
      .replace(/\n?```$/, "")
      .trim();

    try {
      return Response.json(JSON.parse(cleanedText));
    } catch (_) {
      console.error("Failed to parse AI response as JSON:", cleanedText);
      throw new Error("The AI returned an invalid JSON format. Please try again.");
    }
  } catch (error: any) {
    console.error("OpenRouter SDK error:", error);

    let errorMessage = error.message || "An unexpected error occurred with the AI service.";
    let statusCode = 500;

    if (error.name === "PaymentRequiredResponseError" || error.message?.includes("PaymentRequired")) {
      errorMessage = "OpenRouter payment required or spend limit exceeded. Please check your OpenRouter account balance and API key limits.";
      statusCode = 402;
    } else if (error.message?.includes("Provider returned error")) {
      try {
        const rawError = typeof error.raw === "string" ? JSON.parse(error.raw) : error.raw;
        if (rawError?.error) {
          errorMessage = `AI Provider Error: ${rawError.error}`;
        }
      } catch (_) {}
    } else if (error.name === "TooManyRequestsResponseError" || error.status === 429 || error.message?.includes("rate limit")) {
      if (error.message?.includes("free-models-per-day")) {
        errorMessage = "OpenRouter free model daily limit reached. Please add credits to your OpenRouter account or wait until tomorrow.";
      } else {
        errorMessage = "AI service rate limit exceeded. Please try again in a few moments.";
      }
      statusCode = 429;
    } else if (error.status === 401 || error.status === 403) {
      errorMessage = "AI service authentication failed. Please check your OpenRouter API key.";
      statusCode = 401;
    }

    return Response.json(
      { error: errorMessage, details: error.raw || error.message },
      { status: statusCode }
    );
  }
};

export const config: Config = {
  path: "/api/ai/parse",
  method: "POST",
};
