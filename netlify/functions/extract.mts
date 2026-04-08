import type { Config } from "@netlify/functions";

const PDF_SERVICE_URL = "https://pdf-services.adobe.io";

async function getAdobeToken(): Promise<string> {
  const clientId = Netlify.env.get("ADOBE_CLIENT_ID") || "";
  const clientSecret = Netlify.env.get("ADOBE_CLIENT_SECRET") || "";

  const response = await fetch(
    `${Netlify.env.get("PDF_SERVICE_URL") || PDF_SERVICE_URL}/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret }),
    }
  );

  if (!response.ok) {
    throw new Error(`Adobe token request failed: ${response.status}`);
  }

  const data = await response.json();
  return data.access_token;
}

async function pollForCompletion(
  statusUrl: string,
  adobeApiKey: string,
  token: string,
  resultField: string,
  maxAttempts = 30
): Promise<any> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const statusResponse = await fetch(statusUrl, {
      headers: {
        "X-API-Key": adobeApiKey,
        Authorization: `Bearer ${token}`,
      },
    });
    const statusData = await statusResponse.json();

    if (statusData.status === "done") {
      if (statusData.content && statusData.content[resultField]) {
        return statusData.content[resultField];
      }
      throw new Error(`Adobe operation done but missing ${resultField}`);
    }
    if (statusData.status === "failed") {
      throw new Error("Adobe operation failed");
    }

    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error("Adobe operation timed out");
}

export default async (req: Request) => {
  if (req.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  try {
    const formData = await req.formData();
    const file = formData.get("file") as File | null;

    if (!file) {
      return Response.json({ error: "No file uploaded" }, { status: 400 });
    }

    const fileMimeType = file.type;
    const isImage = fileMimeType.startsWith("image/");
    const pdfServiceUrl = Netlify.env.get("PDF_SERVICE_URL") || PDF_SERVICE_URL;
    const adobeApiKey = Netlify.env.get("ADOBE_API_KEY") || Netlify.env.get("ADOBE_CLIENT_ID") || "";

    console.log(`Starting extraction for file: ${file.name} (Type: ${fileMimeType})`);

    // 1. Get Access Token
    const token = await getAdobeToken();

    // 2. Get Upload Presigned URL
    const assetResponse = await fetch(`${pdfServiceUrl}/assets`, {
      method: "POST",
      headers: {
        "X-API-Key": adobeApiKey,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ mediaType: fileMimeType }),
    });

    if (!assetResponse.ok) {
      throw new Error(`Adobe asset creation failed: ${assetResponse.status}`);
    }

    const assetData = await assetResponse.json();
    const { uploadUri, assetID: initialAssetID } = assetData;

    if (!uploadUri || !initialAssetID) {
      throw new Error("Adobe API response missing uploadUri or assetID");
    }

    // 3. Upload Document
    const fileBuffer = await file.arrayBuffer();
    await fetch(uploadUri, {
      method: "PUT",
      headers: { "Content-Type": fileMimeType },
      body: fileBuffer,
    });

    let finalAssetID = initialAssetID;

    // 4. If image, convert to PDF first
    if (isImage) {
      console.log("Converting image to PDF...");
      const createResponse = await fetch(`${pdfServiceUrl}/operation/createpdf/`, {
        method: "POST",
        headers: {
          "X-API-Key": adobeApiKey,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ assetID: initialAssetID }),
      });

      const createStatusUrl = createResponse.headers.get("location");
      if (!createStatusUrl) throw new Error("No status URL for image-to-pdf conversion");

      finalAssetID = await pollForCompletion(createStatusUrl, adobeApiKey, token, "assetID");
    }

    // 5. Extract PDF
    console.log("Extracting structured data...");
    const extractResponse = await fetch(`${pdfServiceUrl}/operation/extractpdf/`, {
      method: "POST",
      headers: {
        "X-API-Key": adobeApiKey,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        assetID: finalAssetID,
        getCharBounds: false,
        includeStyling: false,
        elementsToExtract: ["text", "tables"],
      }),
    });

    const statusUrl = extractResponse.headers.get("location");
    if (!statusUrl) throw new Error("No status URL for extraction");

    // 6. Poll for completion
    const downloadUri = await pollForCompletion(statusUrl, adobeApiKey, token, "downloadUri");

    // 7. Download Result
    console.log("Downloading result...");
    const downloadResponse = await fetch(downloadUri);

    if (!downloadResponse.ok) {
      throw new Error(`Download failed with status ${downloadResponse.status}`);
    }

    const dataBuffer = new Uint8Array(await downloadResponse.arrayBuffer());
    let jsonResult = null;

    // Try parsing as JSON first
    try {
      const textContent = new TextDecoder().decode(dataBuffer).trim();
      if (textContent.startsWith("{") || textContent.startsWith("[")) {
        jsonResult = JSON.parse(textContent);
      }
    } catch (_) {}

    if (!jsonResult) {
      // Check if it's a ZIP file (PK signature)
      if (dataBuffer.length > 4 && dataBuffer[0] === 0x50 && dataBuffer[1] === 0x4b) {
        // Use dynamic import for adm-zip (available in Node.js runtime)
        const AdmZip = (await import("adm-zip")).default;
        const zip = new AdmZip(Buffer.from(dataBuffer));
        const zipEntries = zip.getEntries();
        for (const entry of zipEntries) {
          if (entry.entryName === "structuredData.json") {
            jsonResult = JSON.parse(entry.getData().toString("utf8"));
            break;
          }
        }
      }
    }

    // Final fallback
    if (!jsonResult) {
      try {
        jsonResult = JSON.parse(new TextDecoder().decode(dataBuffer));
      } catch (_) {
        throw new Error("Failed to extract JSON from Adobe response");
      }
    }

    return Response.json(jsonResult);
  } catch (error: any) {
    console.error("Extraction error:", error.message);

    let userMessage = "Failed to extract data from PDF.";
    let statusCode = 500;

    if (error.message?.includes("429")) {
      userMessage = "Adobe PDF Services rate limit exceeded. Please wait a moment and try again.";
      statusCode = 429;
    } else if (error.message?.includes("415")) {
      userMessage = "Unsupported file format. Please ensure you are uploading a valid PDF document.";
      statusCode = 415;
    } else if (error.message?.includes("413")) {
      userMessage = "The uploaded file is too large for Adobe PDF Services to process.";
      statusCode = 413;
    } else if (error.message?.includes("401") || error.message?.includes("403")) {
      userMessage = "Adobe API authentication failed. Please check your API credentials.";
      statusCode = 401;
    }

    return Response.json(
      { error: userMessage, details: error.message },
      { status: statusCode }
    );
  }
};

export const config: Config = {
  path: "/api/extract",
  method: "POST",
};
