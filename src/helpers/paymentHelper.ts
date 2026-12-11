import { normalizeStage } from "../utils/productionStages.js";
import { communityRoomAccessEndsAt } from "../services/communityRoomExpiryService.js";
import crypto from "crypto";
import { PaystackEventData } from "../interface/allInterfaces.js";
import Produce from "../models/produceModel.js";
import Investment from "../models/investmentModel.js";
import User from "../models/userModel.js";
import Wallet from "../models/walletModel.js";
import { awardReferralCommission } from "../services/referralService.js";
import Transaction from "../models/transactionModel.js";
import mongoose from "mongoose";
import { writeAuditLog } from "../services/auditService.js";
import { logInfo, logError } from "../utils/logger.js";
import { matchesPaystackPaymentAmount, paystackAmountSnapshot } from "../utils/paystackAmount.js";
import {
  sendInvestmentPaymentEmail,
  sendWithdrawalCompletedEmail,
} from "../services/emailService.js";
import {
  sendMetaPurchase,
  hashEmail,
  hashExternalId,
} from "../services/metaConversionsApi.js";

// Helper function to generate unique IDs
export const generatePaymentID = () =>
  "RAI-" + crypto.randomBytes(8).toString("hex").toUpperCase();

export const generateOrderID = () =>
  "RAO-" + crypto.randomBytes(8).toString("hex").toUpperCase();

export const generateReference = (prefix = "ps") => {
  const unique = crypto.randomBytes(12).toString("hex"); // 12-char random string
  return `${prefix}_${unique}`;
};

export const handleChargeSuccess = async (
  eventData: PaystackEventData,
): Promise<{
  payment: InstanceType<typeof Transaction> | null;
  investment: InstanceType<typeof Investment> | null;
  newlySettled: boolean;
}> => {
  const session = await mongoose.startSession();
  let payment: InstanceType<typeof Transaction> | null = null;
  let investment: InstanceType<typeof Investment> | null = null;
  let emailTitle = "";
  let newlySettled = false;

  try {
    await session.withTransaction(async () => {
      payment = await Transaction.findOne({
        transactionRef: eventData.reference,
        transactionType: "subscription-payment",
      }).session(session);
      if (!payment) {
        const errorMsg = `Payment record not found for reference: ${eventData.reference}`;
        logError("payment.record_not_found", new Error(errorMsg), {
          reference: eventData.reference,
        });
        throw new Error("Payment record not found");
      }
      const settledPayment = payment;

      const expectedAmount = Math.round(settledPayment.amount * 100);
      const recordedGross = (settledPayment.paystackStatus === "success" || settledPayment.paystackSettlement) && settledPayment.paystackAmount != null
        ? Math.round(settledPayment.paystackAmount * 100) : undefined;
      if (!matchesPaystackPaymentAmount(eventData, expectedAmount, recordedGross)) {
        throw new Error("Payment provider amount or currency mismatch");
      }

      const providerAmounts = paystackAmountSnapshot({ ...eventData, status: "success" }, settledPayment);
      const amountsChanged = Object.entries(providerAmounts).some(([key, value]) => settledPayment.get(key) !== value);
      settledPayment.set(providerAmounts);

      investment = await Investment.findOne({
        user: settledPayment.user,
        produce: settledPayment.produce,
        "track.id": settledPayment.trackId,
        orderStatus: { $ne: "cancelled" },
      }).session(session);
      if (settledPayment.status === "completed" || settledPayment.paystackSettlement === "investment") {
        if (!investment)
          throw new Error("Completed payment is missing its subscription");
        const changed = amountsChanged || settledPayment.status !== "completed" || settledPayment.paystackSettlement !== "investment";
        settledPayment.status = "completed";
        settledPayment.paystackSettlement = "investment";
        if (changed) await settledPayment.save({ session });
        return;
      }

      if (settledPayment.status === "refunded" || settledPayment.paystackSettlement === "wallet-credit") {
        const changed = amountsChanged || settledPayment.status !== "refunded" || settledPayment.paystackSettlement !== "wallet-credit";
        settledPayment.status = "refunded";
        settledPayment.paystackSettlement = "wallet-credit";
        if (changed) await settledPayment.save({ session });
        return;
      }

      const units = settledPayment.units ?? Number(eventData.metadata?.units);
      if (!Number.isSafeInteger(units) || units <= 0)
        throw new Error("Invalid settled unit count");

      // Lock the produce before checking ownership, including wallet/card races.
      const lockedProduce = await Produce.findOneAndUpdate(
        { _id: settledPayment.produce },
        { $inc: { __v: 1 } },
        { new: true, session },
      );
      if (
        !lockedProduce ||
        units < lockedProduce.minimumUnit ||
        units > (lockedProduce.maximumUnit ?? lockedProduce.totalUnit) ||
        units > lockedProduce.remainingUnit ||
        ["suspended", "sold out"].includes(lockedProduce.status) ||
        !lockedProduce.tracks.some(
          (t) =>
            String(t._id) === String(settledPayment.trackId) &&
            t.status !== "closed",
        )
      ) {
        // A provider charge cannot be undone here. Return its full value to the wallet atomically.
        await Wallet.findOneAndUpdate(
          { user: settledPayment.user },
          {
            $inc: { balance: settledPayment.amount },
            $setOnInsert: {
              walletId: `WAL-${settledPayment.user.toString().slice(-8).toUpperCase()}`,
              currency: "NGN",
            },
          },
          { upsert: true, session },
        );
        settledPayment.status = "refunded";
        settledPayment.paystackSettlement = "wallet-credit";
        settledPayment.settlementNote =
          "This track is already owned or no longer available for these units. Your full payment has been credited to your wallet.";
        await settledPayment.save({ session });
        return;
      }
      const produce = await Produce.findOneAndUpdate(
        {
          _id: settledPayment.produce,
          status: { $nin: ["suspended", "sold out"] },
          remainingUnit: { $gte: units },
          tracks: {
            $elemMatch: {
              _id: settledPayment.trackId,
              status: { $ne: "closed" },
            },
          },
        },
        { $inc: { remainingUnit: -units } },
        { new: true, session },
      );
      if (!produce)
        throw new Error("Insufficient units to settle this paid transaction");
      const track = produce.tracks.find(
        (item) => String(item._id) === String(settledPayment.trackId),
      );
      if (!track || !settledPayment.startsAt || !settledPayment.endsAt)
        throw new Error("Payment is missing its selected track schedule");

      if (investment) {
        investment.units += units;
        investment.totalPrice += settledPayment.amount;
        await investment.save({ session });
      } else {
        const created = await Investment.create(
          [
            {
              user: settledPayment.user,
              payment: settledPayment._id,
              produce: settledPayment.produce,
              orderID: generateOrderID(),
              units,
              title: produce.title,
              totalPrice: settledPayment.amount,
              customerEmail: settledPayment.userEmail,
              orderStatus: "confirmed",
              transactionRef: settledPayment.transactionRef,
              duration: produce.duration,
              referralBonus:
                settledPayment.referralBonus ?? produce.referralBonus ?? 50,
              profit: produce.profit,
              stage: normalizeStage(track.stage, produce.category),
              track: {
                id: track._id,
                name: track.name,
                startMonth: track.startMonth,
                endMonth: track.endMonth,
              },
              startsAt: settledPayment.startsAt,
              endsAt: settledPayment.endsAt,
              communityRoomAccessEndsAt: communityRoomAccessEndsAt(
                settledPayment.endsAt,
                normalizeStage(track.stage, produce.category),
              ),
            },
          ],
          { session },
        );
        investment = created[0]!;
      }

      if (
        units === settledPayment.units &&
        investment.payment?.toString() === settledPayment._id.toString()
      ) {
        await awardReferralCommission(
          settledPayment.user.toString(),
          investment._id.toString(),
          session,
        );
      }
      await User.findByIdAndUpdate(
        settledPayment.user,
        { hasActiveInvestment: true },
        { session },
      );

      settledPayment.status = "completed";
      settledPayment.paystackSettlement = "investment";
      await settledPayment.save({ session });
      await writeAuditLog({
        action: "PAYMENT_SETTLED",
        entityType: "PAYMENT",
        entityId: settledPayment.id,
        actorType: "SYSTEM",
        actorId: "paystack",
        actorName: "Paystack",
        details: `Payment ${settledPayment.transactionRef} settled`,
        session,
      });
      emailTitle = produce.title;
      newlySettled = true;
    });
  } finally {
    await session.endSession();
  }

  if (newlySettled && payment) {
    const settled = payment as InstanceType<typeof Transaction>;

    const investor = await User.findById(settled.user)
      .select("firstName email")
      .lean();

    if (investor?.email) {
      void sendInvestmentPaymentEmail(
        investor.email,
        investor.firstName,
        emailTitle,
        settled.amount,
      );
    }

    const purchaseEventId = `purchase_${settled.paymentID}`;

    void sendMetaPurchase({
      eventId: purchaseEventId,

      eventSourceUrl: settled.transactionRef
        ? `https://remoteagricng.com/checkout/verifyPayment?reference=${encodeURIComponent(
            settled.transactionRef,
          )}`
        : "https://remoteagricng.com",

      userData: {
        ...(investor?.email ? { em: [hashEmail(investor.email)] } : {}),

        external_id: [hashExternalId(settled.user.toString())],
      },

      customData: {
        value: settled.amount,
        currency: settled.currency ?? "NGN",
        content_name: emailTitle,
        content_type: "product",
        ...(settled.produce ? { content_ids: [String(settled.produce)] } : {}),
        num_items: settled.units ?? 1,
      },
    }).catch((error) => {
      logError("meta.purchase_capi_failed", error);
    });
  }
  return { payment, investment, newlySettled };
};

export const handleChargeFailed = async (eventData: PaystackEventData) => {
  logInfo("payment.charge_failed", { reference: eventData.reference });

  const payment = await Transaction.findOne({
    transactionRef: eventData.reference,
    transactionType: "investment-payment",
  });

  if (payment && payment.status === "pending") {
    payment.status = "failed";
    await payment.save();
    logInfo("payment.marked_failed", { reference: eventData.reference });
  }
};

export const handleTransferSuccess = async (data: any) => {
  const reference = data.reference;
  if (typeof reference !== "string" || !reference.trim())
    throw new Error("Missing transfer reference");
  const session = await Transaction.startSession();
  let withdrawal: any = null;

  try {
    await session.withTransaction(async () => {
      withdrawal = await Transaction.findOneAndUpdate(
        {
          transactionRef: reference,
          transactionType: "withdrawal",
          withdrawalFlow: { $ne: "manual" },
          status: "pending",
        },
        { status: "completed", transferInitiationStatus: "submitted" },
        { new: true, session },
      );

      if (!withdrawal) return;

      const walletUpdate = await Wallet.updateOne(
        { user: withdrawal.user, lockedBalance: { $gte: withdrawal.amount } },
        { $inc: { lockedBalance: -withdrawal.amount } },
        { session },
      );
      if (walletUpdate.modifiedCount !== 1) {
        throw new Error("Unable to settle withdrawal wallet balance");
      }
    });
  } finally {
    await session.endSession();
  }

  if (!withdrawal) return;

  const user = await User.findById(withdrawal.user)
    .select("firstName email")
    .lean();
  if (user?.email) {
    void sendWithdrawalCompletedEmail(
      user.email,
      user.firstName,
      withdrawal.amount,
    );
  }
};

export const handleTransferFailed = async (data: any) => {
  const reference = data.reference;
  if (typeof reference !== "string" || !reference.trim())
    throw new Error("Missing transfer reference");
  const session = await Transaction.startSession();

  try {
    await session.withTransaction(async () => {
      const withdrawal = await Transaction.findOneAndUpdate(
        {
          transactionRef: reference,
          transactionType: "withdrawal",
          withdrawalFlow: { $ne: "manual" },
          status: "pending",
        },
        { status: "failed", transferInitiationStatus: "rejected" },
        { new: true, session },
      );

      if (!withdrawal) return;

      const walletUpdate = await Wallet.updateOne(
        { user: withdrawal.user, lockedBalance: { $gte: withdrawal.amount } },
        {
          $inc: {
            lockedBalance: -withdrawal.amount,
            balance: withdrawal.amount,
          },
        },
        { session },
      );
      if (walletUpdate.modifiedCount !== 1) {
        throw new Error("Unable to release failed withdrawal balance");
      }
    });
  } finally {
    await session.endSession();
  }
};
