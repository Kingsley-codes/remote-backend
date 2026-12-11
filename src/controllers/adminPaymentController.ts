import type { Request, Response } from "express";
import mongoose from "mongoose";
import crypto from "node:crypto";
import bcrypt from "bcrypt";
import EmailOtp from "../models/emailOtpModel.js";
import { issueEmailOtp } from "../services/otpService.js";
import validator from "validator";
import Transaction from "../models/transactionModel.js";
import Investment from "../models/investmentModel.js";
import Produce from "../models/produceModel.js";
import User from "../models/userModel.js";
import Admin from "../models/adminModel.js";
import {
  generatePaymentID,
  generateOrderID,
  handleChargeSuccess,
} from "../helpers/paymentHelper.js";
import { verifyTransaction } from "../utils/paystackUtils.js";
import { matchesPaystackPaymentAmount, paystackAmountSnapshot } from "../utils/paystackAmount.js";
import { getTrackSchedule } from "../utils/investmentTracks.js";
import { normalizeStage } from "../utils/productionStages.js";
import { communityRoomAccessEndsAt } from "../services/communityRoomExpiryService.js";
import { awardReferralCommission } from "../services/referralService.js";
import {
  writeActorAudit,
  writeActorAuditSafely,
} from "../services/auditService.js";
import {
  sendInvestmentPaymentEmail,
  sendOtpEmail,
} from "../services/emailService.js";
import { logError } from "../utils/logger.js";

// Separate admin entry point; the existing checkout verifier is unchanged.
export async function verifyAdminPayment(req: Request, res: Response) {
  if (!req.admin)
    return res.status(401).json({ message: "Admin authentication required" });
  const reference =
    typeof req.body?.reference === "string" ? req.body.reference.trim() : "";
  if (!/^[A-Za-z0-9._=-]{1,200}$/.test(reference))
    return res
      .status(400)
      .json({ message: "Enter a valid Paystack reference" });
  try {
    const payment = await Transaction.findOne({
      transactionRef: reference,
      transactionType: "subscription-payment",
      paymentMethod: { $in: ["card", "bank"] },
    });
    if (!payment)
      return res
        .status(404)
        .json({ message: "No Paystack payment record matches this reference" });
    const verification = await verifyTransaction(reference);
    const data = verification.data;
    if (!verification.status || !data || data.reference !== reference)
      return res
        .status(400)
        .json({ message: "Paystack could not verify this reference" });
    if (data.status !== "success") {
      const statusMap = {
        pending: "pending", ongoing: "pending", processing: "pending", queued: "pending",
        failed: "failed", abandoned: "abandoned", reversed: "reversed",
      } as const;
      const providerStatus = data.status as keyof typeof statusMap;
      const status = Object.hasOwn(statusMap, providerStatus) ? statusMap[providerStatus] : undefined;
      if (!status) return res.status(409).json({ message: "Paystack returned an unsupported payment status. No status was changed." });
      const settlement = payment.paystackSettlement ??
        (payment.status === "completed" ? "investment" : payment.status === "refunded" ? "wallet-credit" : undefined);
      const update = await Transaction.updateOne(
        // Do not overwrite a settlement that completed while verification ran.
        { _id: payment._id, status: payment.status },
        { $set: {
          // Keep a settled charge's financial amounts; later pending/failed
          // attempts must not replace its recorded actual charge with a quote.
          ...(settlement ? { paystackStatus: data.status } : paystackAmountSnapshot(data, payment)),
          status, ...(settlement ? { paystackSettlement: settlement } : {}),
        } },
        { runValidators: true },
      );
      if (update.matchedCount === 0) return res.status(409).json({
        message: "This payment changed during verification. The list has been refreshed; verify it again to reconcile the latest status.", statusSynced: true,
      });
      if (payment.status !== status) {
        await writeActorAuditSafely(req, {
          action: "STATUS_CHANGE", entityType: "PAYMENT", entityId: String(payment._id),
          details: `Paystack verification reconciled payment status from ${payment.status} to ${status}`,
          changes: { before: { status: payment.status }, after: { status, paystackStatus: data.status } },
        });
      }
      res.locals.auditRecorded = true;
      const messages: Record<string, string> = {
        abandoned: "Paystack reports this payment as abandoned. The payment was not completed.",
        failed: "Paystack reports this payment as failed. The payment was not completed.",
        pending: "Paystack reports this payment as pending. Payment has not been confirmed yet.",
        ongoing: "Paystack reports this payment as ongoing. The customer has not completed payment yet.",
        processing: "Paystack is still processing this payment. Please verify it again later.",
        queued: "Paystack has queued this payment. Payment has not been confirmed yet.",
        reversed: "Paystack reports this payment as reversed. It cannot be confirmed as paid.",
      };
      return res.status(409).json({
        message: messages[data.status] ?? "Paystack has not confirmed this payment as successful.",
        status, paystackStatus: data.status, statusSynced: true,
      });
    }
    // Amount and fee validation is required before fulfilment. Unsuccessful
    // attempts can have an estimated gross amount without settled fee data.
    const recordedGross = (payment.paystackStatus === "success" || payment.paystackSettlement) && payment.paystackAmount != null
      ? Math.round(payment.paystackAmount * 100) : undefined;
    if (!matchesPaystackPaymentAmount(data, Math.round(payment.amount * 100), recordedGross))
      return res
        .status(409)
        .json({
          message:
            "The Paystack amount or currency does not match this payment",
        });
    const result = await handleChargeSuccess(data);
    if (result.payment?.status === "refunded")
      return res
        .status(409)
        .json({ message: result.payment.settlementNote, status: "refunded", paystackStatus: "success", statusSynced: true });
    if (!result.payment || !result.investment)
      throw new Error("Payment settlement did not complete");
    await writeActorAuditSafely(req, {
      action: "PAYMENT_SETTLED",
      entityType: "PAYMENT",
      entityId: String(payment._id),
      details: `Admin verified Paystack reference ${reference}`,
    });
    res.locals.auditRecorded = true;
    return res.json({
      success: true,
      message: result.newlySettled
        ? "Payment verified and investment confirmed"
        : "Payment already verified; no duplicate investment was created",
      data: {
        transactionID: result.payment.transactionID,
        amount: result.payment.amount,
      },
    });
  } catch (error) {
    logError("admin.payment_verify_failed", error);
    return res
      .status(502)
      .json({ message: "Unable to verify this payment. Try again shortly." });
  }
}

export async function getManualPaymentOptions(req: Request, res: Response) {
  if (!req.admin || req.adminRole !== "super-admin")
    return res.status(403).json({ message: "Super admin access required" });
  try {
    const data = await Produce.find({
      status: { $nin: ["suspended", "sold out"] },
      remainingUnit: { $gt: 0 },
      "tracks.status": "active",
    })
      .select(
        "title produceName price minimumUnit maximumUnit totalUnit remainingUnit tracks",
      )
      .sort({ title: 1 })
      .lean();
    return res.json({
      success: true,
      data: data.map((item) => ({
        ...item,
        tracks: item.tracks.filter((track) => track.status !== "closed"),
      })),
    });
  } catch (error) {
    logError("admin.manual_payment_options_failed", error);
    return res
      .status(500)
      .json({ message: "Unable to load available produce" });
  }
}

class PaymentInputError extends Error {
  constructor(
    message: string,
    public status = 409,
  ) {
    super(message);
  }
}

function parseManualPayment(req: Request) {
  const body = req.body ?? {};
  const email =
    typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const reference =
    typeof body.reference === "string" ? body.reference.trim() : "";
  const note = typeof body.note === "string" ? body.note.trim() : "";
  const { produceId, trackId, units, amount, idempotencyKey } = body;
  if (
    !validator.isEmail(email) ||
    !mongoose.isObjectIdOrHexString(produceId) ||
    !mongoose.isObjectIdOrHexString(trackId) ||
    !Number.isSafeInteger(units) ||
    units < 1 ||
    !Number.isFinite(amount) ||
    amount <= 0 ||
    !reference ||
    reference.length > 200 ||
    note.length > 1000 ||
    typeof idempotencyKey !== "string" ||
    !/^[A-Za-z0-9._:-]{16,128}$/.test(idempotencyKey)
  ) {
    throw new PaymentInputError(
      "Provide a valid email, produce, track, whole unit count, amount and payment reference",
      400,
    );
  }
  const key = `manual:${idempotencyKey}`;
  const hash = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        email,
        produceId,
        trackId,
        units,
        amount,
        reference,
        note,
        idempotencyKey,
        admin: String(req.admin),
      }),
    )
    .digest("hex");
  return {
    email,
    reference,
    note,
    produceId: produceId as string,
    trackId: trackId as string,
    units: units as number,
    amount: amount as number,
    key,
    hash,
  };
}

export async function requestManualPaymentOtp(req: Request, res: Response) {
  if (!req.admin || req.adminRole !== "super-admin")
    return res.status(403).json({ message: "Super admin access required" });
  try {
    const { hash } = parseManualPayment(req);
    const admin = await Admin.findById(req.admin).select("email").lean();
    if (!admin)
      return res.status(401).json({ message: "Admin account unavailable" });
    const code = await issueEmailOtp({
      email: admin.email,
      userId: `admin:${req.admin}`,
      purpose: "admin-manual-payment",
      payload: { requestHash: hash },
    });
    await sendOtpEmail(admin.email, code, "admin-manual-payment");
    res.locals.auditRecorded = true;
    const [local, domain] = admin.email.split("@");
    return res.json({
      success: true,
      message:
        "Verification code sent to your admin email. It expires in 10 minutes.",
      email: `${local?.slice(0, 2)}***@${domain}`,
    });
  } catch (error) {
    if (error instanceof PaymentInputError)
      return res.status(error.status).json({ message: error.message });
    logError("admin.manual_payment_otp_failed", error);
    return res
      .status(503)
      .json({
        message:
          "Unable to send your verification code. Please try again shortly.",
      });
  }
}

export async function createManualPayment(req: Request, res: Response) {
  if (!req.admin || req.adminRole !== "super-admin")
    return res.status(403).json({ message: "Super admin access required" });
  let session: mongoose.ClientSession | undefined;
  try {
    const {
      email,
      reference,
      note,
      produceId,
      trackId,
      units,
      amount,
      key,
      hash,
    } = parseManualPayment(req);
    // Completed retries do not require a second OTP or create another payment.
    const completed = await Transaction.findOne({ idempotencyKey: key });
    if (completed) {
      if (completed.idempotencyRequestHash !== hash)
        throw new PaymentInputError(
          "This request key was already used for different payment details",
        );
      res.locals.auditRecorded = true;
      return res.json({
        success: true,
        message: "This payment was already recorded",
        data: {
          transactionID: completed.transactionID,
          amount: completed.amount,
        },
      });
    }
    const code = typeof req.body.otp === "string" ? req.body.otp.trim() : "";
    if (!/^\d{6}$/.test(code))
      throw new PaymentInputError(
        "Enter the six-digit verification code sent to your admin email",
        400,
      );
    // Increment outside the payment transaction so failed attempts cannot roll back.
    const otp = await EmailOtp.findOneAndUpdate(
      {
        userId: `admin:${req.admin}`,
        purpose: "admin-manual-payment",
        "payload.requestHash": hash,
        expiresAt: { $gt: new Date() },
        attempts: { $lt: 5 },
      },
      { $inc: { attempts: 1 } },
      { new: true },
    ).select("+codeHash");
    if (!otp || !(await bcrypt.compare(code, otp.codeHash)))
      throw new PaymentInputError(
        "Invalid or expired verification code. Request a new code if needed.",
        400,
      );
    session = await mongoose.startSession();
    const paymentSession = session;
    const result = await paymentSession.withTransaction(async () => {
      const existing = await Transaction.findOne({
        idempotencyKey: key,
      }).session(paymentSession);
      if (existing) {
        if (existing.idempotencyRequestHash !== hash)
          throw new PaymentInputError(
            "This request key was already used for different payment details",
          );
        return { payment: existing, created: false, firstName: "", title: "" };
      }
      // Consume once, in the same transaction as the payment and ownership.
      const consumed = await EmailOtp.findOneAndDelete(
        {
          _id: otp._id,
          userId: `admin:${req.admin}`,
          purpose: "admin-manual-payment",
          "payload.requestHash": hash,
          expiresAt: { $gt: new Date() },
        },
        { session: paymentSession },
      );
      if (!consumed)
        throw new PaymentInputError(
          "This verification code has expired or already been used",
          400,
        );
      if (
        await Transaction.exists({ manualPaymentReference: reference }).session(
          paymentSession,
        )
      )
        throw new PaymentInputError(
          "This manual payment reference has already been recorded",
        );
      const user = await User.findOne({ email, status: "active" }).session(
        paymentSession,
      );
      if (!user)
        throw new PaymentInputError(
          "No active user has this email. Create the user account first.",
          404,
        );
      // Lock and reserve stock before checking or updating the user's ownership.
      const produce = await Produce.findOneAndUpdate(
        {
          _id: produceId,
          status: { $nin: ["suspended", "sold out"] },
          remainingUnit: { $gte: units },
          minimumUnit: { $lte: units },
          $or: [
            { maximumUnit: { $gte: units } },
            { maximumUnit: { $exists: false } },
          ],
          tracks: { $elemMatch: { _id: trackId, status: { $ne: "closed" } } },
        },
        { $inc: { remainingUnit: -units } },
        { new: true, session: paymentSession },
      );
      if (!produce || units > (produce.maximumUnit ?? produce.totalUnit))
        throw new PaymentInputError(
          "The produce, track or requested units are no longer available",
        );
      const track = produce.tracks.find(
        (item) => String(item._id) === trackId,
      )!;
      const total = Math.round(produce.price * units * 100) / 100;
      if (
        !Number.isSafeInteger(Math.round(total * 100)) ||
        total <= 0 ||
        amount !== total
      )
        throw new PaymentInputError(
          "The payment amount must match the current produce price multiplied by units",
        );
      const schedule = getTrackSchedule(track.startMonth, produce.duration);
      const admin = await Admin.findById(req.admin)
        .select("firstName lastName")
        .session(paymentSession);
      const transactionID = generatePaymentID();
      const [payment] = await Transaction.create(
        [
          {
            user: user._id,
            transactionType: "subscription-payment",
            transactionID,
            paymentID: transactionID,
            produce: produce._id,
            trackId: track._id,
            startsAt: schedule.startDate,
            endsAt: schedule.endDate,
            amount: total,
            units,
            currency: "NGN",
            userEmail: email,
            paymentMethod: "manual",
            status: "completed",
            manualPaymentReference: reference,
            settlementNote: note || undefined,
            initiatedByAdmin: req.admin,
            adminName: admin
              ? `${admin.firstName} ${admin.lastName}`.trim()
              : "Super admin",
            idempotencyKey: key,
            idempotencyRequestHash: hash,
          },
        ],
        { session: paymentSession },
      );
      let investment = await Investment.findOne({
        user: user._id,
        produce: produce._id,
        "track.id": track._id,
        orderStatus: { $ne: "cancelled" },
      }).session(paymentSession);
      if (investment) {
        if (investment.status === "completed")
          throw new PaymentInputError(
            "This user has already completed this track. Select another track.",
          );
        investment.units += units;
        investment.totalPrice += total;
        investment.orderStatus = "confirmed";
        await investment.save({ session: paymentSession });
      } else {
        const created = await Investment.create(
          [
            {
              user: user._id,
              produce: produce._id,
              payment: payment!._id,
              orderID: generateOrderID(),
              title: produce.title,
              units,
              totalPrice: total,
              orderStatus: "confirmed",
              customerEmail: email,
              duration: produce.duration,
              profit: produce.profit,
              referralBonus: produce.referralBonus ?? 50,
              stage: normalizeStage(track.stage, produce.category),
              track: {
                id: track._id,
                name: track.name,
                startMonth: track.startMonth,
                endMonth: track.endMonth,
              },
              startsAt: schedule.startDate,
              endsAt: schedule.endDate,
              communityRoomAccessEndsAt: communityRoomAccessEndsAt(
                schedule.endDate,
                normalizeStage(track.stage, produce.category),
              ),
            },
          ],
          { session: paymentSession },
        );
        investment = created[0]!;
      }
      await User.updateOne(
        { _id: user._id },
        { hasActiveInvestment: true },
        { session: paymentSession },
      );
      await awardReferralCommission(
        String(user._id),
        String(investment!._id),
        paymentSession,
      );
      await writeActorAudit(req, {
        action: "PAYMENT_SETTLED",
        entityType: "PAYMENT",
        entityId: String(payment!._id),
        details: `Manual payment ${transactionID}: ${units} units of ${produce.title}; reference ${reference}`,
        session: paymentSession,
      });
      return {
        payment: payment!,
        created: true,
        firstName: user.firstName,
        title: produce.title,
      };
    });
    res.locals.auditRecorded = true;
    if (result.created)
      void sendInvestmentPaymentEmail(
        email,
        result.firstName,
        result.title,
        result.payment.amount,
      ).catch((error) => logError("admin.manual_payment_email_failed", error));
    return res
      .status(result.created ? 201 : 200)
      .json({
        success: true,
        message: result.created
          ? "Manual payment recorded and investment confirmed"
          : "This payment was already recorded",
        data: {
          transactionID: result.payment.transactionID,
          amount: result.payment.amount,
        },
      });
  } catch (error) {
    if (error instanceof PaymentInputError)
      return res.status(error.status).json({ message: error.message });
    if ((error as { code?: number }).code === 11000)
      return res
        .status(409)
        .json({
          message:
            "This payment reference or request has already been recorded. Refresh transactions before retrying.",
        });
    logError("admin.manual_payment_failed", error);
    return res
      .status(500)
      .json({
        message:
          "Unable to record this payment. Retry with the same request before starting a new one.",
      });
  } finally {
    await session?.endSession();
  }
}
