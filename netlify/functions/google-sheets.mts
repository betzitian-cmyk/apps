import type { Config } from "@netlify/functions";
import { google } from "googleapis";

function getOAuth2Client() {
  const clientId = Netlify.env.get("GOOGLE_CLIENT_ID");
  const clientSecret = Netlify.env.get("GOOGLE_CLIENT_SECRET");
  const appUrl = (Netlify.env.get("APP_URL") || "").replace(/\/$/, "");
  const redirectUri = `${appUrl}/auth/google/callback`;

  if (!clientId || !clientSecret) {
    throw new Error("Google OAuth credentials not configured. Please set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.");
  }
  if (!appUrl) {
    throw new Error("APP_URL environment variable is missing.");
  }

  return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
}

export default async (req: Request) => {
  const url = new URL(req.url);
  const path = url.pathname;

  // GET /api/auth/google/url
  if (path === "/api/auth/google/url" && req.method === "GET") {
    try {
      const oauth2Client = getOAuth2Client();
      const authUrl = oauth2Client.generateAuthUrl({
        access_type: "offline",
        scope: [
          "https://www.googleapis.com/auth/spreadsheets",
          "https://www.googleapis.com/auth/userinfo.email",
        ],
        prompt: "consent",
      });
      return Response.json({ url: authUrl });
    } catch (error: any) {
      return Response.json({ error: error.message }, { status: 500 });
    }
  }

  // GET /auth/google/callback
  if (path.startsWith("/auth/google/callback") && req.method === "GET") {
    const code = url.searchParams.get("code");
    if (!code) {
      return new Response("No code provided", { status: 400 });
    }

    try {
      const oauth2Client = getOAuth2Client();
      const { tokens } = await oauth2Client.getToken(code);

      // Return HTML that posts tokens to opener window
      const html = `
        <html>
          <body>
            <script>
              if (window.opener) {
                window.opener.postMessage({ type: 'OAUTH_AUTH_SUCCESS', tokens: ${JSON.stringify(tokens)} }, '*');
                window.close();
              } else {
                window.location.href = '/';
              }
            </script>
            <p>Authentication successful. This window should close automatically.</p>
          </body>
        </html>
      `;
      return new Response(html, {
        headers: { "Content-Type": "text/html" },
      });
    } catch (error: any) {
      return new Response(`Authentication failed: ${error.message}`, { status: 500 });
    }
  }

  // POST /api/sheets/append
  if (path === "/api/sheets/append" && req.method === "POST") {
    try {
      const { spreadsheetId, data, tokens } = await req.json();

      if (!tokens) {
        return Response.json(
          { error: "Not connected to Google Sheets. Please click 'Connect Sheets' first." },
          { status: 401 }
        );
      }
      if (!data) {
        return Response.json({ error: "No data provided" }, { status: 400 });
      }

      const oauth2Client = getOAuth2Client();
      oauth2Client.setCredentials(tokens);
      const sheets = google.sheets({ version: "v4", auth: oauth2Client });

      let targetSpreadsheetId = spreadsheetId;

      if (!targetSpreadsheetId) {
        const spreadsheet = await sheets.spreadsheets.create({
          requestBody: {
            properties: { title: "Extracted Invoices" },
            sheets: [
              {
                properties: {
                  title: "Invoices",
                  gridProperties: { frozenRowCount: 1 },
                },
              },
            ],
          },
        });
        targetSpreadsheetId = (spreadsheet as any).data.spreadsheetId;

        const headers = [
          "Invoice #", "PO #", "Date", "Due Date", "Vendor", "BN",
          "GST/HST #", "QST #", "PST/RST #", "Total", "Currency",
          "Tax Group", "Tax", "Subtotal", "Summary",
        ];
        await sheets.spreadsheets.values.update({
          spreadsheetId: targetSpreadsheetId!,
          range: "Invoices!A1",
          valueInputOption: "RAW",
          requestBody: { values: [headers] },
        });
      }

      const values = [
        data.invoiceNumber || "",
        data.poNumber || "",
        data.date || "",
        data.dueDate || "",
        data.vendorName || "",
        data.vendorTaxNumbers?.businessNumber || "",
        data.vendorTaxNumbers?.gstHst || "",
        data.vendorTaxNumbers?.qst || "",
        data.vendorTaxNumbers?.pst || data.vendorTaxNumbers?.rst || "",
        data.total || 0,
        data.currency || "",
        data.taxGroup || "",
        data.tax || 0,
        data.subtotal || 0,
        data.summary || "",
      ];

      await sheets.spreadsheets.values.append({
        spreadsheetId: targetSpreadsheetId!,
        range: "Invoices!A:A",
        valueInputOption: "USER_ENTERED",
        requestBody: { values: [values] },
      });

      return Response.json({ success: true, spreadsheetId: targetSpreadsheetId });
    } catch (error: any) {
      return Response.json({ error: error.message }, { status: 500 });
    }
  }

  return Response.json({ error: "Not found" }, { status: 404 });
};

export const config: Config = {
  path: [
    "/api/auth/google/url",
    "/api/auth/google/status",
    "/auth/google/callback",
    "/auth/google/callback/",
    "/api/sheets/append",
  ],
};
