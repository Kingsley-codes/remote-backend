import type { PaystackEventData } from "../interface/allInterfaces.js";

type ProviderAmounts = Pick<PaystackEventData, "amount" | "currency" | "requested_amount" | "fees">;
const positiveKobo = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

// Only accept data from server-side Paystack verification or a signed webhook.
export const paystackAmountSnapshot = (
  data: ProviderAmounts & { status?: string },
  previous?: { paystackRequestedAmount?: number | null; paystackFees?: number | null },
) => ({
  paystackAmount: positiveKobo(data.amount) ? data.amount / 100 : null,
  paystackRequestedAmount: positiveKobo(data.requested_amount) ? data.requested_amount / 100 : previous?.paystackRequestedAmount ?? null,
  paystackFees: typeof data.fees === "number" && Number.isSafeInteger(data.fees) && data.fees >= 0 ? data.fees / 100 : previous?.paystackFees ?? null,
  paystackCurrency: typeof data.currency === "string" ? data.currency.toUpperCase() : null,
  ...(typeof data.status === "string" ? { paystackStatus: data.status } : {}),
});

export const matchesPaystackPaymentAmount = (
  data: ProviderAmounts,
  expectedAmountKobo: number,
  recordedGrossAmountKobo?: number,
): boolean => {
  if (!positiveKobo(expectedAmountKobo) || !positiveKobo(data.amount) ||
      typeof data.currency !== "string" || data.currency.toUpperCase() !== "NGN") return false;

  // Once settled, compare future verifications against the recorded gross charge.
  if (recordedGrossAmountKobo != null &&
      (!positiveKobo(recordedGrossAmountKobo) || data.amount !== recordedGrossAmountKobo)) return false;

  if (data.requested_amount != null && data.requested_amount !== expectedAmountKobo) return false;
  if (data.amount < expectedAmountKobo) return false;
  if (data.amount === expectedAmountKobo || recordedGrossAmountKobo != null) return true;

  // Paystack may add customer-paid fees. Its authenticated original request
  // confirms the investment principal even if settled fees are not returned.
  if (data.requested_amount === expectedAmountKobo) return true;

  // Older provider responses may omit requested_amount; reconcile using fees.
  return typeof data.fees === "number" && Number.isSafeInteger(data.fees) &&
    data.fees > 0 && data.amount - data.fees === expectedAmountKobo;
};
