import { Schema, model, InferSchemaType, HydratedDocument } from "mongoose";

const transactionSchema = new Schema(
  {
    user: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    transactionType: {
      type: String,
      enum: [
        "subscription-payment",
        "withdrawal",
        "referral-reward",
        "harvest-return",
      ],
      required: true,
      index: true,
    },
    produce: {
      type: String,
      ref: "Produce",
    },
    trackId: { type: Schema.Types.ObjectId },
    startsAt: { type: Date },
    endsAt: { type: Date },
    rolloverInvestment: { type: Schema.Types.ObjectId, ref: "Investment" },
    transactionID: {
      type: String,
      required: true,
      unique: true,
    },
    paymentID: {
      type: String,
    },
    idempotencyKey: {
      type: String,
      unique: true,
      sparse: true,
    },
    idempotencyRequestHash: {
      type: String,
    },
    userEmail: {
      type: String,
    },
    amount: {
      type: Number,
      required: true,
    },
    // Provider amounts are stored in naira, separately from investment principal.
    paystackAmount: { type: Number, min: 0 },
    paystackRequestedAmount: { type: Number, min: 0 },
    paystackFees: { type: Number, min: 0 },
    paystackCurrency: { type: String },
    paystackStatus: { type: String },
    paystackSettlement: { type: String, enum: ["investment", "wallet-credit"] },
    referralBonus: { type: Number, min: 0 },
    manualPaymentReference: {
      type: String,
      trim: true,
      unique: true,
      sparse: true,
    },
    settlementNote: { type: String },
    initiatedByAdmin: { type: Schema.Types.ObjectId, ref: "Admin" },
    adminName: { type: String },
    walletBalanceBefore: { type: Number },
    walletBalanceAfter: { type: Number },
    withdrawalFlow: { type: String, enum: ["manual", "paystack"] },
    withdrawalBankAccount: {
      type: new Schema(
        {
          accountName: { type: String, required: true },
          accountNumber: { type: String, required: true },
          bankCode: { type: String, required: true },
          bankName: { type: String },
        },
        { _id: false },
      ),
      select: false,
    },
    approvedBy: { type: Schema.Types.ObjectId, ref: "Admin" },
    approvedAt: { type: Date },
    cancellationReason: { type: String, trim: true, maxlength: 1000 },
    cancelledBy: { type: Schema.Types.ObjectId, ref: "Admin" },
    cancelledAt: { type: Date },
    withdrawalReceipt: {
      type: new Schema(
        {
          url: { type: String, required: true },
          publicId: { type: String, required: true },
          fileName: { type: String, required: true },
          mimeType: { type: String, required: true },
          size: { type: Number, required: true },
          uploadedAt: { type: Date, default: Date.now },
        },
        { _id: false },
      ),
    },
    withdrawalEmailStatus: {
      type: String,
      enum: ["pending", "sent", "failed"],
    },
    units: {
      type: Number,
      min: 1,
    },
    currency: {
      type: String,
      default: "NGN",
    },
    referredUser: {
      type: Schema.Types.ObjectId,
      ref: "User",
    },
    referralRewardInvestment: {
      type: Schema.Types.ObjectId,
      ref: "Investment",
    },
    transactionRef: {
      type: String,
      index: true,
    },
    authorizationUrl: {
      type: String,
    },
    accessCode: {
      type: String,
    },
    initializationStatus: {
      type: String,
      enum: ["processing", "initialized", "failed"],
    },
    transferInitiationStatus: {
      type: String,
      enum: ["processing", "submitted", "uncertain", "rejected"],
    },
    transferRecipientCode: {
      type: String,
    },
    paymentMethod: {
      type: String,
      enum: ["card", "bank", "wallet", "manual"],
    },
    status: {
      type: String,
      enum: [
        "pending",
        "completed",
        "refunded",
        "abandoned",
        "reversed",
        "cancelled",
        "failed",
      ],
      default: "pending",
      index: true,
    },
  },
  { timestamps: true },
);

transactionSchema.index(
  { referralRewardInvestment: 1 },
  {
    unique: true,
    partialFilterExpression: {
      transactionType: "referral-reward",
      referralRewardInvestment: { $exists: true },
    },
  },
);

export type Transaction = InferSchemaType<typeof transactionSchema>;
export type TransactionDocument = HydratedDocument<Transaction>;

const Transaction = model<Transaction>("Transaction", transactionSchema);
export default Transaction;
