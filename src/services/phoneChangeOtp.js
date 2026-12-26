import { randomInt } from "node:crypto";
import { config } from "../config/env.js";

const expiryMs = 5 * 60_000;
const resendMs = 60_000;

// sends sms
async function sendSms(phoneNumber, code) {
  if (!config.BULKSMSBD_API_KEY || !config.BULKSMSBD_SENDER_ID) {
    throw new Error("BulkSMSBD credentials are missing");
  }
  const response = await fetch("https://bulksmsbd.net/api/smsapi", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    body: new URLSearchParams({
      api_key: config.BULKSMSBD_API_KEY,
      senderid: config.BULKSMSBD_SENDER_ID,
      type: "text",
      number: phoneNumber.slice(1),
      message: `Your Texting App phone change code is ${code}`,
    }),
  });
  const result = await response.json();
  if (!response.ok || Number(result.response_code) !== 202) {
    throw new Error("BulkSMSBD rejected the phone change SMS");
  }
}

// creates phone change otp
export function createPhoneChangeOtp(deliver = sendSms, now = Date.now) {
  const pending = new Map();

  return {
    async send(userId, currentPhone, newPhone) {
      if (pending.get(userId)?.resendAt > now()) return false;

      // reserve the request before sending so concurrent taps share the cooldown
      const code = randomInt(100000, 1000000).toString();
      const challenge = {
        resendAt: now() + resendMs,
        expiresAt: 0,
        attempts: 5,
      };
      pending.set(userId, challenge);
      const cleanup = setTimeout(() => {
        if (pending.get(userId) === challenge) pending.delete(userId);
      }, expiryMs + 10_000);
      cleanup.unref();

      await deliver(newPhone, code);
      Object.assign(challenge, {
        currentPhone,
        newPhone,
        code,
        expiresAt: now() + expiryMs,
      });
      return true;
    },

    consume(userId, newPhone, code) {
      const challenge = pending.get(userId);
      if (
        !challenge ||
        challenge.expiresAt <= now() ||
        !challenge.attempts ||
        challenge.newPhone !== newPhone
      )
        return null;

      challenge.attempts -= 1;
      if (challenge.code !== code) return null;
      challenge.attempts = 0;
      return challenge.currentPhone;
    },
  };
}

export const phoneChangeOtp = createPhoneChangeOtp();
