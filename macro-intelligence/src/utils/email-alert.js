/**
 * Email Alert — Resend HTTP API, budget-cap alerts only.
 *
 * Telegram is the always-on channel (every failure kind). Email exists
 * for exactly one kind — budget — because that is the one failure class
 * that is not a bug and not an outage: it is the cost guard working as
 * designed, and the founder wants it in an inbox he checks even when
 * he's not watching Telegram.
 *
 * Silent no-op without RESEND_API_KEY/ALERT_EMAIL, same pattern as the
 * Telegram alert being a no-op without its own two secrets — a missing
 * secret must never be the reason the pipeline itself fails.
 */

const RESEND_URL = 'https://api.resend.com/emails';
const TIMEOUT_MS = 15000;

/**
 * @param {object} params
 * @param {string} params.subject
 * @param {string} params.html
 * @returns {Promise<boolean>} true if sent, false if not configured
 */
export async function sendEmailAlert({ subject, html }) {
  const apiKey = process.env.RESEND_API_KEY;
  const to = process.env.ALERT_EMAIL;
  if (!apiKey || !to) return false;

  const res = await fetch(RESEND_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    // onboarding@resend.dev needs no domain verification, but only
    // delivers to the Resend account's own verified address — which is
    // exactly ALERT_EMAIL here. Swap this once a sending domain is set up.
    body: JSON.stringify({
      from: 'MacroIntelligence Corp <onboarding@resend.dev>',
      to: [to],
      subject,
      html,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    const err = await res.text().catch(() => 'unknown');
    throw new Error(`[Resend] sendEmailAlert failed: HTTP ${res.status} — ${err}`);
  }
  return true;
}
