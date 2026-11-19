import { Request, Response, NextFunction } from "express";
import User from "../models/userModel.js";
import Admin from "../models/adminModel.js";
import { verifyIdentityToken } from "../services/tokenService.js";
import { logError } from "../utils/logger.js";

export const requireTrustedOrigin = (req: Request, res: Response): boolean => {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return true;
  const origin = req.get("origin");
  const allowedOrigins = [process.env.FRONTEND_URL, process.env.FRONTEND_LOCALHOST]
    .filter((value): value is string => Boolean(value));
  if (origin && allowedOrigins.includes(origin)) return true;
  res.status(403).json({ status: "fail", message: "Invalid request origin" });
  return false;
};

export const trustedOriginOnly = (req: Request, res: Response, next: NextFunction) => {
  if (!requireTrustedOrigin(req, res)) return;
  next();
};

// Protection Middleware
export const userAuthenticate = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const authorization = req.get("authorization");
    const bearer = authorization?.startsWith("Bearer ");
    const token = authorization !== undefined
      ? (bearer ? authorization.slice(7) : undefined)
      : req.cookies?.user_token;

    if (!token) {
      return res.status(401).json({
        status: "fail",
        message: "Not authorized, no token",
      });
    }

    const decoded = verifyIdentityToken(token, "user");

    const currentUser = await User.findOne({ _id: decoded.id, status: "active" });
    if (!currentUser) throw new Error("User not found");
    if (currentUser.sessionVersion !== decoded.sv) throw new Error("Session revoked");
    // Explicitly supplied, verified Bearer tokens are not ambient browser
    // credentials. Cookie-authenticated mutations still require a trusted Origin.
    if (!bearer && !requireTrustedOrigin(req, res)) return;

    req.user = currentUser._id;
    return next();
  } catch (err: any) {
    logError("auth.user_rejected", err, { path: req.originalUrl });
    const message =
      err.name === "JsonWebTokenError" || err.message === "Invalid token"
        ? "Invalid token"
        : err.name === "TokenExpiredError"
          ? "Session expired"
          : "Not authorized";

    return res.status(401).json({
      status: "fail",
      message,
    });
  }
};

export const optionalUserAuthenticate = async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const token = req.cookies.user_token;
    if (token) {
      const decoded = verifyIdentityToken(token, "user");
      const user = await User.findOne({ _id: decoded.id, status: "active" }).select("sessionVersion");
      if (user) {
        if (user.sessionVersion !== decoded.sv) throw new Error("Session revoked");
        if (!requireTrustedOrigin(req, _res)) return;
        req.user = user._id;
      }
    }
  } catch {
    // Public endpoints remain accessible when a cookie is missing or stale.
  }
  next();
};

export const adminAuthenticate = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    let token = req.cookies.admin_token;

    if (!token) {
      return res.status(401).json({
        status: "fail",
        message: "Not authorized, no token",
      });
    }

    const decoded = verifyIdentityToken(token, "admin");

    const currentUser = await Admin.findOne({ _id: decoded.id, status: "active" });
    if (!currentUser) throw new Error("Admin not found");
    if (currentUser.sessionVersion !== decoded.sv) throw new Error("Session revoked");
    if (!requireTrustedOrigin(req, res)) return;

    req.admin = currentUser._id;
    req.adminRole = currentUser.role;
    return next();
  } catch (err: any) {
    logError("auth.admin_rejected", err, { path: req.originalUrl });
    const message =
      err.name === "JsonWebTokenError" || err.message === "Invalid token"
        ? "Invalid token"
        : err.name === "TokenExpiredError"
          ? "Session expired"
          : "Not authorized";

    return res.status(401).json({
      status: "fail",
      message,
    });
  }
};

// Must run after adminAuthenticate; the role comes from the current database record.
export const requireSuperAdmin = (req: Request, res: Response, next: NextFunction) => {
  if (!req.admin || req.adminRole !== "super-admin") {
    return res.status(403).json({ status: "fail", message: "Super admin access required" });
  }
  return next();
};

// Community supports both account types. A valid admin session takes priority.
export const optionalForumAuthenticate = async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (req.cookies.admin_token) {
      const decoded = verifyIdentityToken(req.cookies.admin_token, "admin");
      const admin = await Admin.findOne({ _id: decoded.id, status: "active" });
      // Hydration applies the schema default to accounts created before
      // sessionVersion existed, just as the dashboard authentication does.
      if (admin && admin.sessionVersion === decoded.sv) {
        if (!requireTrustedOrigin(req, res)) return;
        req.admin = admin._id;
        req.adminRole = admin.role;
        return next();
      }
    }
  } catch { /* Fall back to the regular user session. */ }
  return optionalUserAuthenticate(req, res, next);
};
