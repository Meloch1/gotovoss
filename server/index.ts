import express from "express";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import { existsSync } from "fs";
import paymentsRouter from "./routes/payments.js";
import referralRouter from "./routes/referral.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
app.use(cors());
app.use(express.json());

app.get("/api/healthz", (_req, res) => res.json({ status: "ok" }));
app.use("/api/payments", paymentsRouter);
app.use("/api/referral", referralRouter);

// Serve built frontend
const staticDir = path.resolve(__dirname, "../public");
if (existsSync(staticDir)) {
  app.use(express.static(staticDir));
  app.get("*", (_req, res) => {
    res.sendFile(path.join(staticDir, "index.html"));
  });
}

const port = Number(process.env.PORT ?? 8080);

// Start server immediately (non-blocking DB init)
app.listen(port, "0.0.0.0", () => {
  console.log(`[Server] Listening on port ${port}`);
  startupTasks();
});

async function startupTasks() {
  // Init DB
  try {
    const { initDb } = await import("./db.js");
    await initDb();
  } catch (err: any) {
    console.error("[DB] Error:", err.message);
  }

  // Setup Telegram bot
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const domain = process.env.APP_DOMAIN;
  if (!token || !domain) {
    console.warn("[Bot] TELEGRAM_BOT_TOKEN or APP_DOMAIN not set — skipped");
    return;
  }
  const appUrl = `https://${domain}/`;
  const webhookUrl = `https://${domain}/api/payments/webhook`;
  try {
    const r = await tgPost(token, "setWebhook", { url: webhookUrl });
    console.log(r.ok ? `[Bot] Webhook: ${webhookUrl}` : `[Bot] Webhook failed: ${r.description}`);
    await tgPost(token, "setChatMenuButton", {
      menu_button: { type: "web_app", text: "Играть 🚀", web_app: { url: appUrl } },
    });
    await tgPost(token, "setMyCommands", {
      commands: [
        { command: "start", description: "Открыть StreamRush 🚀" },
        { command: "play", description: "Запустить игру" },
      ],
    });
    console.log("[Bot] Setup complete");
  } catch (e) {
    console.error("[Bot] Error:", e);
  }
}

async function tgPost(token: string, method: string, body: object): Promise<{ ok: boolean; description?: string }> {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json() as Promise<{ ok: boolean; description?: string }>;
}
