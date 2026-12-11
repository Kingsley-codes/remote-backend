import rateLimit from "express-rate-limit";
import {
  verifyAdminPayment,
  createManualPayment,
  getManualPaymentOptions,
  requestManualPaymentOtp,
} from "../controllers/adminPaymentController.js";
import express from "express";
import {
  getAdminTransactions,
  getAdminTransactionDetails,
} from "../controllers/adminTransactionController.js";
import {
  getAllUsers,
  suspendUser,
  activateUser,
  getInvestmentStats,
  getInvestments,
  getAllWithdrawals,
  getAllPayments,
  getAllFarmers,
  markPhysicalProduceDelivered,
  approveCashHarvestReturn,
  createFarmer,
  updateFarmer,
  deleteFarmer,
  updateFundingStatus,
  getDashboardOverview,
  getDashboardStats,
} from "../controllers/adminDashboardController.js";
import {
  adminAuthenticate,
  requireSuperAdmin,
} from "../middleware/authenticationMiddleware.js";
import {
  cleanupUploadedFiles,
  handleUploadErrors,
  uploadProducerImages,
  uploadWithdrawalReceipt,
} from "../middleware/uploadMiddleware.js";

import { adminWithdrawBalance } from "../controllers/adminWalletController.js";
import {
  approveWithdrawal,
  cancelWithdrawal,
  getWithdrawalDetails,
} from "../controllers/manualWithdrawalController.js";

const adminDashboardRouter = express.Router();
const manualPaymentOtpLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 5,
  keyGenerator: (req) => String(req.admin),
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    message: "Too many verification code requests. Try again in 10 minutes.",
  },
});

adminDashboardRouter.post(
  "/transactions/verify-paystack",
  adminAuthenticate,
  verifyAdminPayment,
);

adminDashboardRouter.get(
  "/transactions/manual-payment-options",
  adminAuthenticate,
  requireSuperAdmin,
  getManualPaymentOptions,
);

adminDashboardRouter.post(
  "/transactions/manual-payment/otp",
  adminAuthenticate,
  requireSuperAdmin,
  manualPaymentOtpLimiter,
  requestManualPaymentOtp,
);

adminDashboardRouter.post(
  "/transactions/manual-payment",
  adminAuthenticate,
  requireSuperAdmin,
  createManualPayment,
);
adminDashboardRouter.get(
  "/transactions",
  adminAuthenticate,
  getAdminTransactions,
);
adminDashboardRouter.get(
  "/transactions/:id",
  adminAuthenticate,
  getAdminTransactionDetails,
);
adminDashboardRouter.post(
  "/users/:userId/withdraw",
  adminAuthenticate,
  adminWithdrawBalance,
);
adminDashboardRouter.get("/overview", adminAuthenticate, getDashboardOverview);
adminDashboardRouter.get("/stats", adminAuthenticate, getDashboardStats);

adminDashboardRouter.get("/users", adminAuthenticate, getAllUsers);
adminDashboardRouter.post("/users/suspend", adminAuthenticate, suspendUser);
adminDashboardRouter.post("/users/activate", adminAuthenticate, activateUser);

adminDashboardRouter.get(
  "/investmets-stats",
  adminAuthenticate,
  getInvestmentStats,
);
adminDashboardRouter.get("/investments", adminAuthenticate, getInvestments);
adminDashboardRouter.patch(
  "/investments/:investmentId/mark-delivered",
  adminAuthenticate,
  markPhysicalProduceDelivered,
);
adminDashboardRouter.patch(
  "/investments/:investmentId/approve-cash-return",
  adminAuthenticate,
  approveCashHarvestReturn,
);
adminDashboardRouter.get("/payments", adminAuthenticate, getAllPayments);
adminDashboardRouter.get("/withdrawals", adminAuthenticate, getAllWithdrawals);
adminDashboardRouter.get(
  "/withdrawals/:withdrawalId",
  adminAuthenticate,
  getWithdrawalDetails,
);
adminDashboardRouter.post(
  "/withdrawals/:withdrawalId/cancel",
  adminAuthenticate,
  cancelWithdrawal,
);
adminDashboardRouter.post(
  "/withdrawals/:withdrawalId/approve",
  adminAuthenticate,
  cleanupUploadedFiles,
  uploadWithdrawalReceipt,
  handleUploadErrors,
  approveWithdrawal,
);

adminDashboardRouter.use("/farmers", adminAuthenticate, requireSuperAdmin);
adminDashboardRouter.get("/farmers", getAllFarmers);
adminDashboardRouter.post(
  "/farmers",
  cleanupUploadedFiles,
  uploadProducerImages,
  handleUploadErrors,
  createFarmer,
);
adminDashboardRouter.patch(
  "/farmers/:farmerId",
  cleanupUploadedFiles,
  uploadProducerImages,
  handleUploadErrors,
  updateFarmer,
);
adminDashboardRouter.patch("/farmers/:farmerId/funding", updateFundingStatus);
adminDashboardRouter.delete("/farmers/:farmerId", deleteFarmer);

export default adminDashboardRouter;
