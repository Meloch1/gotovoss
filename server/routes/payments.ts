import { Router } from "express";
import { getPool } from "../db.js";

const router = Router();

const STAR_PACKS: Record<string, { gameStars: number; tgStars: number; label: string }> = {
  pack_1:     { gameStars: 1,     tgStars: 1,     label: "1 Звезда" },
  pack_500:   { gameStars: 500,   tgStars: 500,   label: "500 Звёзд" },
  pack_1500:  { gameStars: 1500,  tgStars: 1500,  label: "1500 Звёзд" },
  pack_5000:  { gameStars: 5000,  tgStars: 5000,  label: "5000 Звёзд" },
  pack_15000: { gameStars: 15000, tgStars: 15000, label: "15000 Звёзд" },
};

function tgApi(method: string) {
  return `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`;
}

async function tgPost(method: string, body: object): Promise<any> {
  const res = await fetch(tgApi(method), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

// POST /api/payments/invoice
router.post("/invoice", async (req, res) => {
  try {
    const { packId, telegramUserId, customAmount } = req.body as {
      packId: string;
      telegramUserId: string;
      customAmount?: number;
    };

    if (!telegramUserId) { res.status(400).json({ error: "Нет telegramUserId" }); return; }

    let pack: { gameStars: number; tgStars: number; label: string };
    let resolvedPackId = packId;

    if (packId === "custom") {
      const amount = Math.floor(Number(customAmount));
      if (!amount || amount < 1 || amount > 100000) {
        res.status(400).json({ error: "Сумма должна быть от 1 до 100 000" }); return;
      }
      pack = { gameStars: amount, tgStars: amount, label: `${amount} Звёзд` };
      resolvedPackId = `custom_${amount}`;
    } else {
      const found = STAR_PACKS[packId];
      if (!found) { res.status(400).json({ error: "Неверный пак" }); return; }
      pack = found;
    }

    const payload = `${telegramUserId}:${resolvedPackId}:${Date.now()}`;
    const result = await tgPost("createInvoiceLink", {
      title: pack.label,
      description: `Пополнение StreamRush на ${pack.gameStars} ⭐`,
      payload,
      currency: "XTR",
      prices: [{ label: pack.label, amount: pack.tgStars }],
    });

    if (!result.ok) { res.status(500).json({ error: result.description || "Ошибка Telegram API" }); return; }

    const pool = getPool();
    await pool.query(
      `INSERT INTO purchases (telegram_user_id, pack_id, game_stars, tg_stars, telegram_payload, status, claimed)
       VALUES ($1, $2, $3, $4, $5, 'pending', 0)`,
      [String(telegramUserId), resolvedPackId, pack.gameStars, pack.tgStars, payload]
    );

    res.json({ invoiceUrl: result.result });
  } catch (e: any) {
    console.error("[payments/invoice]", e.message);
    res.status(500).json({ error: "Internal error" });
  }
});

// POST /api/payments/webhook
router.post("/webhook", async (req, res) => {
  try {
    const update = req.body as any;

    if (update.pre_checkout_query) {
      await tgPost("answerPreCheckoutQuery", { pre_checkout_query_id: update.pre_checkout_query.id, ok: true });
      res.json({ ok: true }); return;
    }

    if (update.message?.successful_payment) {
      const payload: string = update.message.successful_payment.invoice_payload;
      const buyerId = String(update.message.from?.id ?? "");
      const pool = getPool();

      const { rows: purchases } = await pool.query(
        `SELECT * FROM purchases WHERE telegram_payload = $1 AND status = 'pending' LIMIT 1`, [payload]
      );
      await pool.query(
        `UPDATE purchases SET status = 'completed' WHERE telegram_payload = $1 AND status = 'pending'`, [payload]
      );

      if (purchases.length > 0 && buyerId) {
        const bonusStars = Math.floor(purchases[0].game_stars * 0.05);
        if (bonusStars > 0) {
          const { rows: refs } = await pool.query(
            `SELECT * FROM referrals WHERE referred_id = $1 LIMIT 1`, [buyerId]
          );
          if (refs.length > 0) {
            await pool.query(
              `INSERT INTO purchases (telegram_user_id, pack_id, game_stars, tg_stars, telegram_payload, status, claimed)
               VALUES ($1, 'referral_bonus', $2, 0, $3, 'completed', 0)`,
              [refs[0].referrer_id, bonusStars, `referral:${refs[0].referrer_id}:from:${buyerId}:${Date.now()}`]
            );
            await pool.query(
              `UPDATE referrals SET total_bonus_earned = total_bonus_earned + $1 WHERE id = $2`,
              [bonusStars, refs[0].id]
            );
          }
        }
      }
      res.json({ ok: true }); return;
    }

    const text: string = update.message?.text ?? "";
    const chatId: number = update.message?.chat?.id;
    if (chatId && (text === "/start" || text === "/play" || text.startsWith("/start ") || text.startsWith("/play "))) {
      const domain = process.env.APP_DOMAIN;
      const parts = text.trim().split(" ");
      const startParam = parts[1] ?? "";
      const refCode = startParam.startsWith("ref_") ? startParam.slice(4) : "";
      const appUrl = refCode ? `https://${domain}/?ref=${refCode}` : `https://${domain}/`;
      await tgPost("sendMessage", {
        chat_id: chatId,
        text: "🚀 *StreamRush* — стримерский краш\\-симулятор\\!\n\nВыходи в эфир, расти множитель и забирай деньги до краша\\.",
        parse_mode: "MarkdownV2",
        reply_markup: { inline_keyboard: [[{ text: "🚀 Запустить игру", web_app: { url: appUrl } }]] },
      });
    }
    res.json({ ok: true });
  } catch (e: any) {
    console.error("[payments/webhook]", e.message);
    res.json({ ok: true });
  }
});

// GET /api/payments/credits/:userId
router.get("/credits/:userId", async (req, res) => {
  try {
    const pool = getPool();
    const { rows } = await pool.query(
      `SELECT id, game_stars FROM purchases
       WHERE telegram_user_id = $1 AND status = 'completed' AND claimed = 0`,
      [req.params.userId]
    );
    const total = rows.reduce((sum: number, r: any) => sum + r.game_stars, 0);
    if (rows.length > 0) {
      await pool.query(
        `UPDATE purchases SET claimed = 1 WHERE telegram_user_id = $1 AND status = 'completed' AND claimed = 0`,
        [req.params.userId]
      );
    }
    res.json({ credits: total, count: rows.length });
  } catch (e: any) {
    console.error("[payments/credits]", e.message);
    res.status(500).json({ error: "DB error" });
  }
});

export default router;
